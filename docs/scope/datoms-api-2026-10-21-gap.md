# Gap analysis: DATOMS API reference of 21 Oct 2026 against Nexus today

- **New source:** `docs/source/datoms-api-v4-2026-10-21.pdf`, "Datoms Public API – Endpoint Reference v4, last updated 21 Oct 2026" (33 pages). Markdown copy: `docs/source/datoms-api-v4.md`. Received from the vendor on 2026-12-04.
- **Old source:** `docs/source/datoms-api-v4.pdf`. Its cover says **"Last updated: 16 Sep 2026"** (some notes call it the 7 Oct copy; the file itself says 16 Sep). `docs/07` and ADRs 0005 and 0010 cite it.
- **Compared against (main at `0ad76bb`, 2026-12-04):** `packages/datoms-client` (paths, `mapping.ts`, zod schemas, `budget.ts`, `api.ts` 422 halving, `retry.ts` Retry-After, `http.ts`, fixtures, CLI), `packages/connectors/*`, `apps/worker` (catalogue sync, live poll, asset-state, auth gate), `docs/07-datoms-integration.md`, `docs/scope/api-availability.md`, ADRs 0005, 0010, 0012, 0013 and 0014, `docs/source/datoms-parameters.md`, `db/seeds/datoms-parameters.sql`, migration `0010_energy_parameters.sql`, and the recorded live facts (bulk rows carry no site or status fields; null values are dropped; 401 `INVALID_TOKEN` on 2026-12-04).
- **Method:** text extracted from both PDFs (`pdftotext -raw`) and read in full. Appendix A was parsed and diffed key by key against the parameter list. **No live DATOMS call was made** (the key is invalid and `DATOMS_LIVE` stays off). No product code was changed. Every code change below is a proposal.
- **Author:** datoms-integration agent, branch `docs-datoms-api-2026-10-21`, 2026-12-04.

## 1. Summary: the changes that matter most

1. **Alerts now exist in the API: Customer Events** (`GET /v4/orgs/{orgId}/events` and three related endpoints). They cover faults, threshold violations, maintenance and activities (DG on or off, offline or online), with 365-day retention. ADR 0014 removed Notifications (R-40, R-41, S6-04, S6-08) only because "DATOMS had no alert data". That reason no longer holds. Bringing Notifications back is a decision for Ahmed (**Q76**) and needs the key permission `events_read` (**Q77**) and a new ADR (ADR 0015 proposed). Section 8.
2. **The asset status is defined.** List Assets `status` is worked out at each call from the latest reading against the asset's offline timeout (**300 s** unless set otherwise). The labels per category are `running`, `stopped`, `connected`, `disconnected` and `offline`. Status is null for every other category. Q8 and Q47 are answered. Nexus reads the list every 300 s, so a status that lasts under 5 minutes is never seen. Reading it every **60 s** costs 1 request per 1,000 assets out of 60 per minute (**Q54**). The five labels can be seeded in `status_map` (**Q78**). Section 4.
3. **The rate limits are per API key and organisation, not per IP, and the 30-day bulk cap is gone.** The reference says "There is no weekly or monthly rate limit". `budget.ts` still enforces a `30d` window of 60,000F. A 429 from any endpoint blocks every DATOMS call, because the tracker has one global `blockedUntil`. New per-endpoint windows are needed for sites (60/min) and events (30/5 min, 300/h, 4,000/24 h, at most 2 at once). Section 5.
4. **New: List Sites** (`GET /v4/orgs/{orgId}/sites`) gives site id, name, site type and position. Sites become first-class for linking (ADR 0012), including sites that have no assets yet. Site positions bring the project-position question back (**Q79**, Q55). Section 7.
5. **Lifecycle.** List Assets returns only `active` assets by default; `lifecycle_status=all` adds deactivated ones. Today a deactivated asset drops out of the walk and is **retired** after 2 complete walks. Fleet mode never returns deactivated assets, but id mode does (**Q80**). Section 4.2.
6. **Facts that close old questions:** "An asset's ID never changes" (Q11). "A missing or invalid reading is null" (Q42). Parameter data types are given (Q22). "Any other category: none yet: `parameters` is an empty object" (Q51, Q63). Bulk rows carry only `asset_id`, `success`, `data.time` and `data.parameters` (this confirms the live facts and contradicts the premise of ADR 0010). Section 12.
7. **What did not change:** the paths, the bulk modes, the 422 formula, the credit unit F, the `X-RateLimit-Unit` rule, the per-asset latest limits and the Appendix A keys (all 164 keys, labels and units match the 12 Oct list, with the small exceptions in section 9). Nexus's client already does all of these correctly.

## 2. What changed between the 16 Sep and 21 Oct references

| Topic | 16 Sep 2026 (repo PDF) | 21 Oct 2026 (new) |
|---|---|---|
| Endpoints | List Assets, Get Latest, Bulk | **+ List Sites, + Customer Events (4 paths)** |
| Auth | "Bearer token … from the Datoms login API or your administrator"; session or fixed token | "API key issued by Datoms"; per-endpoint permissions: read access to assets, `bulk_latest_telemetry_read`, sites read, `events_read`; no IP allow-list needed (optional IP restriction) |
| List Assets fields | `id`, `name`, `created_at`, `asset_info` (make, model, sl_no, kva, capacity) | + `lifecycle_status`, `category_id`, `category_name`, `site_id`, `site_name`, `latitude`, `longitude`, `status`; asset info for 15 categories plus a default; status rules |
| List Assets query | `page`, `limit` | + `lifecycle_status` (`active` default, `inactive`, `all`); unknown query parameters are ignored |
| List Assets limit | "per-IP limit of 60 requests per 60-second window" | "60 calls per rolling minute, per API key and organization … no hourly or daily cap" |
| Asset id | "Currently the legacy integer id … net-new assets … fall back to the asset UUID" | "numeric Datoms ID as a string, or a UUID … **An asset's ID never changes**" |
| Get Latest | example keys `temperature`, `pressure` | the parameter set per category (103/4/34/23, others `{}`); every key present; null = missing or invalid; decimals rounded to at most 4 places; `*_time` keys are Unix seconds |
| Bulk rows | "exactly the current DG projection (103 parameters)" | "the parameter set for the asset's category" (Appendix A) |
| Bulk fleet mode | "every asset in your read scope" | "every **active** asset you can access (the same assets List Assets returns by default)"; id mode serves active and deactivated |
| Bulk ids | `string[]` | numeric (JSON number or string) or UUID; `7469` and `"7469"` are duplicates; any malformed id rejects the request |
| Bulk body | — | **unknown fields are rejected with 400** |
| Bulk credit caps | 4F / 8F / 100F / 2,500F / **60,000F per 30 days** | 4F / 8F / 100F / 2,500F; **"There is no weekly or monthly rate limit"** |
| F | "the number of assets you can access" | "active and deactivated" |
| Bulk errors | 400, 401, 403, 422, 429, 502, 503, 504 | same codes; 400 adds "unknown field; body isn't JSON" |
| Error body | documented: `{ success:false, status:"failure", error:{ code, message } }` | **not documented** (codes only) |
| Appendix A | none | all keys with label, unit and type for 4 categories |

## 3. Paths

| Item | Reference | Nexus today | Gap |
|---|---|---|---|
| Base | `https://api.datoms.io` + `/v4/orgs/{orgId}/…` | `DEFAULT_BASE_URL = 'https://api.datoms.io/v4'` (`src/config.ts`); `DatomsHttp.request` builds `${baseUrl}/orgs/${encodeURIComponent(orgId)}${path}` (`src/http.ts`); host allow-list `api.datoms.io`, https, no port, query or credentials | None |
| List Assets | `GET /assets?page&limit[&lifecycle_status]` | `ASSET_LIST_PATH = '/assets'`, `assetListQuery(page, limit)` (`src/mapping.ts`) | `lifecycle_status` is never sent (section 4.2) |
| Bulk | `POST /assets/telemetry/latest/query` | `BULK_LATEST_PATH` (`src/mapping.ts`) | None |
| Per-asset latest | `GET /assets/{assetId}/data/latest` | CLI only (`packages/datoms-client/scripts/live.ts`, `allowPerAssetLatest`); `PER_ASSET_LATEST` guard in `http.ts`; `test/boundaries.test.ts` | None |
| Sites | `GET /sites?page&limit` | not built | New (section 7) |
| Events | `GET /events`, `/assets/{assetId}/events`, `/sites/{siteId}/events`, `/events/{eventId}` | not built | New (section 8). Proposal: the product uses only `GET /events`; the other three stay CLI-only, guarded like `data/latest` |
| `orgId` | "numeric. Must match your API key's organization" (mismatch = 403) | `DATOMS_ORG_ID` is not checked as numeric | **Proposal:** reject a non-numeric `DATOMS_ORG_ID` at config load (`createDatomsConfig`), so a typo fails at start and does not become a 403 that trips the shared 15-minute auth pause |

## 4. List Assets

### 4.1 Fields: what the reference gives, what Nexus reads, what it could read

| Field | Reference | Nexus reads (`mapping.ts`) | Stored | Gap or note |
|---|---|---|---|---|
| `id` | string; numeric as a string, or UUID; **never changes** | `z.union([safe string 1..128, int])` → `externalId` | `core.asset.external_id` | Q11 answered. The "relink history" fallback in `07` §6 is no longer needed for asset ids |
| `name` | string | `sanitizeText` | `core.asset.name` | None |
| `created_at` | date-time UTC | `createdAt` | `core.asset.source_created_at` | The reference sample omits it; the field table lists it. None |
| `lifecycle_status` | `active` or `inactive` | `lifecycleStatus`, display only (Q40) | `core.asset.source_lifecycle_status` | Values are now known (Q40 answered). The query parameter is not used (4.2) |
| `category_id` | integer or null; "selects the asset_info keys and the telemetry parameter set" | `mapCategoryId` → `sourceTypeId` | `core.asset.source_type_id` (asset-state job) | None. The reference uses the id, not the name, to select the parameter set; Nexus keys the dictionary by name (ADR 0011, Q41 still open) |
| `category_name` | string or null | `sourceTypeName` | `core.asset.source_type_name` | None |
| `asset_info` | object; make, model, sl_no first, then the category keys; every key present, null when not recorded | stored whole; 5 typed columns (Q67) | `core.asset.asset_info` + `make`, `model`, `serial_no`, `rated_kva`, `capacity` | Section 10 |
| `site_id`, `site_name` | string or null; null "when the asset is in no site, **or its site isn't visible to you**" | `sourceSite`, `reportedSite` | `core.asset.source_site_id`, `source_site_name`; linking through `core.project_source` | A site that becomes invisible to the key (customer-group change) clears the reported site (Q67 rule). Placement keeps the asset's project (ADR 0012 §4.2). No change |
| `latitude`, `longitude` | number or null; **"The GPS position in the asset's latest reading when valid, as on the Datoms map; otherwise the stored location"**; never (0,0) or (−1,−1); both set or both null | `mapLocation` (range, not 0,0) | `asset_location_current` + history (asset-state job, on change) | For vehicles and moving equipment this is **live GPS tracking**, which makes Q55 more pressing. (−1,−1) is filtered by DATOMS already |
| `status` | string or null; per-category labels (4.3) | `sourceStatus` (max 64 chars) | `asset_status_current` + history (on change) | Section 4.3 |
| `pagination` | total, page, limit, total_pages | `mapPagination`; complete walk = unique ids equal `total` | `sync_run.details` | `total` counts the **matching** assets: with the default filter, active ones only |

Nexus already reads every List Assets field. The gaps are the `lifecycle_status` query parameter (4.2), the status cadence (4.3) and the label seed (4.4).

### 4.2 `lifecycle_status` (`active` | `inactive` | `all`)

- **Today:** `assetListQuery` sends only `page` and `limit`, so DATOMS returns active assets only. When DATOMS deactivates an asset, it disappears from the walk. After `catalogue.retire_after_misses` (2) complete walks Nexus sets `retired_at` (`07` §6), unless one sync would retire more than 5% of assets. Deactivation and deletion look the same to Nexus.
- **Reference facts:** fleet mode returns "every active asset … (the same assets List Assets returns by default)". Id mode serves active and deactivated assets. Customer Events cover "assets … active or deactivated". F counts active and deactivated assets.
- **Option (Q80):** walk with `lifecycle_status=all`. Then:
  - Retire only assets that are missing from the `all` walk (deleted in DATOMS).
  - A deactivated asset stays, with `source_lifecycle_status = 'inactive'` shown as reported.
  - The live poll's fleet mode already skips inactive assets. With id mode or the subset, an inactive asset still answers, which is harmless.
  - `07` §6 and the Q40 note say lifecycle "never decides status, counts, poll scope or retirement". Using it to tell *deleted* from *deactivated* changes the retire rule, so this needs Ahmed's decision.
- **Cost:** the same walk, the same pages (one page per 1,000 assets).

### 4.3 How status is worked out, and what it means for asset-state (Q54) and the pins

The reference (List Assets, "Status by category"):

| category_id | Category | Values |
|---|---|---|
| 18 | DG Set | `running`, `stopped`, `disconnected`, `offline` |
| 71 | Fuel Tank | `connected`, `disconnected`, `offline` |
| 79 | AC Sub-Meter | `connected`, `disconnected`, `offline` |
| 93 | Solar Inverter | `connected`, `disconnected`, `offline` |
| any other | — | null |

- It is "worked out, each time you call". A reading is *recent* if it is no older than the asset's offline timeout, **300 s unless set otherwise**.
- No recent reading: `offline` if every device linked to the asset is offline; otherwise `disconnected`.
- Recent reading: a DG Set is `running` if the reading reports the engine on, otherwise `stopped`. The other three categories are `connected`.

**What Nexus reads today.** The `asset-state` job walks the list every `poll.asset_list_interval_seconds` (300 s) and right after each catalogue sync. It writes `asset_status_current` and `asset_status_history` on change only, with `observed_at` = read time. The fixture of 2026-10-22 has `connected` 13, `running` 4, `offline` 3, `stopped` 2 and null 52. `disconnected` has not been seen yet.

**Effects:**

1. **Status changes shorter than the read interval are lost.** A DG that runs for 4 minutes between two reads 300 s apart never appears as `running`. The timeline "observed by Nexus" has a precision of 300 s (R-23, R-33, C12).
2. **Q54 can now be answered on facts.** One read costs one request per 1,000 assets against 60 per minute per key and organisation, and no bulk credits.
   - 74 assets every 60 s: 1 request per minute (1.7% of the list limit).
   - 20,000 assets every 60 s: 20 requests per minute (33%). The hourly catalogue walk adds 20 requests once an hour.
   - Under the dev share 0.1 the list cap is 6 per minute, which still allows one walk per minute up to 5,000 assets.
   - **Recommendation:** set `poll.asset_list_interval_seconds` to **60** (migration; the setting is refused by the API's write guard, so it cannot be changed from the admin screen). A status change then reaches the screen in about 60 s plus one push. Cheaper alternatives are 120 s, or letting the asset-state walk also serve the hourly catalogue.
3. **DATOMS's 300 s recency rule equals Nexus's `display.stale_after_seconds` (300 s, ADR 0013).** Q8 is answered for the default timeout. The settings already match, so ADR 0013 rule 6 needs no change. Per-asset timeouts ("unless set otherwise") are not exposed by the API (**Q82**).
4. **The word "offline" now clashes in a concrete way.** DATOMS `offline` means "no recent reading and every device offline" (from 300 s). Nexus's "Offline" freshness label means "no newer packet for 24 h" (ADR 0013). Both can show on one asset with different meanings. ADR 0013 "To watch" already proposes changing only the UI text; this is now worth doing (**Q78** part b).
5. **Pins and Box 2.**
   - Pin colours come from `telemetry.status_map`, which has no seeded DATOMS rows. Each label shows `unknown` until an admin maps it through the linking to-do.
   - The five documented labels can be seeded now (**Q78**). The buckets are `running`, `idle`, `maintenance`, `off` and `unknown` (`status_map.display_status` CHECK). `connected`, `disconnected` and `offline` do not fit them cleanly: is a connected meter "running"? Is `disconnected` "off" or "unknown"? That is Ahmed's decision.
   - Categories other than 18, 71, 79 and 93 have **no status by design** ("Any other: null"). Their pins show no DATOMS status, which matches R-21 as built ("Build partly").
6. **The DG `mc_st` parameter** ("Machine Status", integer) is very likely the "engine on" input of `running` / `stopped`. Nexus still never derives a status from it (hard rule 1). The DATOMS `status` field is the status.

### 4.4 Positions and the map

- Positions come from the latest reading's GPS when it is valid, else from the stored location. So for DGs the list position follows the DG's GPS, the same value as the `lat` / `long` parameters (ADR 0013 kept those as ordinary parameters; no change needed).
- For Car, Bus, Truck and the pickups in Construction Equipment this is live vehicle tracking. The withheld-category setting (Q55) and the unmerged `Q71-location-reviewed-categories` branch stay necessary.
- A 60 s asset-state cadence (4.3) would also make moving-asset positions six times more frequent in `asset_location_history`. The privacy decision (Q55) should cover that.

## 5. Rate limits

### 5.1 Comparison

| Endpoint | 21 Oct reference | Nexus code today | `docs/07` today | Gap |
|---|---|---|---|---|
| List Assets | **60 calls per rolling minute per API key and organisation**; every page is one call; **no hourly or daily cap**; headers Limit/Remaining/Reset; Retry-After on 429 | `ASSET_LIST_REQUESTS_PER_MINUTE = 60` (`budget.ts:40`), group `assets`, × share; comment "per IP" | §2.1 "60 requests per 60 s **per IP**" | Number unchanged; **scope is the key, not the IP**: every process using the same key (worker, CLI, another Innovo integration on that key) shares it, and a second key has its own. Wording fix only |
| Get Latest (per asset) | per key, **per asset**: 8 / 5 min, 80 / 1 h, 1,500 / 24 h; headers report the tightest window | not in the tracker (CLI only); CLI `MAX_LATEST_IDS = 10`, one call per id | §2.2 same numbers | None |
| Bulk requests | **240 per minute per API key and organisation** | `REQUESTS_PER_MINUTE = 240`, group `bulk` | §2.3 same | None |
| Bulk credits | **organisation-wide**, both modes one pool, counted in in-fleet asset rows (with or without data; foreign ids free): **4F / 1 min, 8F / 5 min, 100F / 1 h, 2,500F / 24 h rolling. "There is no weekly or monthly rate limit."** | `CREDIT_WINDOWS` = 1m 4, 5m 8, 1h 100, 24h 2,500 and **`30d` 60,000** (`budget.ts:29-35`) | §2.3 table has "30 days rolling 60,000F"; §4 item 2 lists "30 d"; ADR 0005 and `12` cite "72% of the 30-day cap" | **Remove the 30-day window** (it was dropped from the reference) |
| F | assets the org can access, **active and deactivated**, rounded up to 500, minimum 500 | `setFleetSize(active.size)`: known, non-retired assets | §2.3 "fleet size rounded up to 500" | If deactivated assets exist, Nexus's F is lower than DATOMS's, so Nexus's caps are lower: conservative, safe. Note only |
| `X-RateLimit-Unit` | every bulk response; `asset-read-credits` (rows counted) or `requests` (nothing counted, for example an empty page) | `readRateLimit` reads Unit first; `applyHeaders` uses Remaining only when Unit is `asset-read-credits` | §2.3 "Read the Unit first" | None |
| 422 | "doesn't count against your quota" | credits 0 for non-2xx; one request counted | §2.3 | None (counting the request is conservative) |
| List Sites | **60 requests per minute per API key and organisation**; Retry-After on 429 | — | — | New group `sites` |
| Customer Events | **one quota per key and organisation, shared by all four events endpoints: 30 / 5 min, 300 / 1 h, 4,000 / 24 h. At most 2 events requests at once per key** (a third gets 429); headers report the tightest window | — | — | New group `events` with three windows; the worker runs one events request at a time |
| 429 handling | per endpoint: Retry-After; for events "the seconds to wait"; for per-asset latest "the wait needed for every exhausted window" | `withRetry` waits Retry-After (cap 120 s); `account()` calls `budget.blockUntil(now + Retry-After)`, and `check()` refuses **every** call while `blockedUntil` runs, whatever the group | §4 item 20 | **A 429 from the Asset List (or, later, sites or events) pauses the bulk poll too.** Make `blockUntil` per group |
| 503 | List Assets: "Temporarily unavailable, **or latest readings can't be read**; retry after Retry-After or a short delay" | 5xx back off 1, 2, 4, 8 s with jitter; Retry-After is ignored on 503 | §4 item 4 | Honour `Retry-After` on 503 when present (max of backoff and Retry-After, same 120 s cap) |

### 5.2 Exact constants and code to change

| File | Today | Proposed |
|---|---|---|
| `packages/datoms-client/src/budget.ts:34` | `{ name: '30d', ms: 30 * DAY, perF: 60_000 }` in `CREDIT_WINDOWS` | **Delete the entry.** `CREDIT_WINDOWS` = 1m 4F, 5m 8F, 1h 100F, 24h 2,500F |
| `budget.ts:20` `BUDGET_RESTORE_DAYS = 30` | restores 30 days for the 30-day window | Keep 30: the optional monthly allowance (`DATOMS_MONTHLY_CREDIT_ALLOWANCE`, Q5) still uses a 30-day window. Change the comment ("for the monthly allowance, not a DATOMS limit"). `retention.api_call_days` minimum stays 30 |
| `budget.ts:39-40` | comment "60 per 60 s per IP" | "60 per rolling minute per API key and organisation; no hourly or daily cap". Value 60 unchanged |
| `budget.ts:43` `CallGroup` | `'bulk' \| 'assets'` | `'bulk' \| 'assets' \| 'sites' \| 'events'` |
| `budget.ts` new | — | `SITES_REQUESTS_PER_MINUTE = 60`; `EVENT_WINDOWS = [{ '5m', 5 min, 30 }, { '1h', 1 h, 300 }, { '24h', 24 h, 4_000 }]` (request counts, × share); `EVENTS_MAX_CONCURRENT = 2` (the worker uses 1) |
| `budget.ts:193, 265-271, 397-403` | one `blockedUntil` for all calls | `blockedUntil` per `CallGroup`; `blockUntil(group, untilMs)`; `loadBlockUntil` returns one value per group (from `rate_limit.mode`) |
| `budget.ts` `ApiCallRecord.mode`, `UsageBucket.group` | `'fleet' \| 'id' \| 'assets'`, `'bulk' \| 'assets'` | add `'sites'` and `'events'` |
| `apps/worker/src/budget/api-call-store.ts:47, 92, 126` | `mode === 'assets' ? 'assets' : 'bulk'` | map each mode to its group, so events calls are not counted as bulk on restore or on the health page |
| `packages/datoms-client/src/api.ts:84-85` | `ENDPOINT_ASSETS`, `ENDPOINT_BULK` | add `ENDPOINT_SITES = 'sites.list'`, `ENDPOINT_EVENTS = 'events.list'` (`integration.api_call.endpoint` is free text: no migration) |
| `packages/datoms-client/src/retry.ts:79-83` | Retry-After only for 429 | also for 503 when the header is present |
| `packages/datoms-client/src/client.ts:24`, `scripts/live.ts:7, 57`, `apps/worker/src/jobs/asset-state.job.ts:20` | "per IP" comments | "per API key and organisation" |
| `db/schema.sql:1258` (and `0004_live_poll_settings.sql`, frozen) | setting description says "per IP" | new migration updates the description (with the 60 s value if Q54 says so) |
| `packages/shared/src/schemas/admin-integrations.ts:137` `BUDGET_WINDOWS` | `1h`, `24h`, `30d` usage sums (no caps) | keep (usage display only); split `listCalls` / `bulkCalls` into per-endpoint counts once sites and events exist |
| Tests that assert the 30-day cap | `test/budget.test.ts:32`, `test/qa-edge-cases.test.ts:352`, `test/s3-03-abort-and-limits.test.ts:248`, `test/s3-03-budget.test.ts:112` | assert the four windows; move 30-day usage checks to the `monthly-allowance` window |
| `docs/07` §2.1, §2.3 table and text, §4 items 2, 16, 20; ADR 0005 Context; `docs/12` §0 note | 30-day cap, "per IP" | as above. The ADR 0005 conclusion stands: a second full-fleet poller still exceeds the 5 min (125%), 1 h (120%) and 24 h (115%) caps. The binding cap for one poller becomes 5 min (62.5%) instead of 30 days (72%) |

`.claude/agents/datoms-integration.md` line 16 also says "per IP". Agents do not edit `.claude` config; Ahmed may want to update it.

## 6. Bulk Fetch Latest

| Point | Reference | Nexus today | Gap |
|---|---|---|---|
| Fleet mode | `page`, `limit` 1–500, **default 100**; empty body = page 1, default limit; active assets only; fixed order; "keep the same limit throughout a scan" | always sends `{ page, limit }` with limit 500 or the learned size (`startLimit`); never an empty body | None. The default of 100 never applies because the limit is always sent |
| Id mode | 1–500 unique ids; numeric (number or string) or UUID; `7469` = `"7469"`; any malformed id rejects the whole request; active and deactivated served | `bulkByIds`: `new Set(ids)` of strings, chunks of 500 (`MAX_BULK_LIMIT`); ids come from `core.asset.external_id` (validated by `rawAssetRowSchema`). CLI `MAX_BULK_IDS = 10` (`packages/datoms-client/scripts/guards.ts`) | Product: none. **One malformed id in a chunk fails all 500.** Ids are validated on the way in, so the risk is low; a defensive check (`^\d+$` or UUID) before sending would turn a 400 for a whole chunk into one skipped id. The CLI cap of 10 stays as a safety limit for live checks (ADR 0005), well under the 500 the API allows |
| Unknown body fields | **rejected with 400** | bodies built only by `bulkFleetRequest` / `bulkIdRequest` (`mapping.ts`): exactly `{page, limit}` or `{asset_ids}` | None. Proposal: a unit test that pins the exact body keys (XS) |
| `success: false` rows | `{ asset_id, success:false }`: no usable reading; in id mode also ids not in the fleet ("don't infer ownership"; refresh ids from List Assets) | `mapBulkRows` → `noData`; unknown ids → `unknownIds` and an early catalogue sync (at most every 5 min) | None |
| Row content | `asset_id`, `success`, `data.time`, `data.parameters` (category set from Appendix A; other categories `{}`) | as recorded since 2026-10-12: no site, status, location, type or alert fields | Confirms the live facts. Status, site and position stay on List Assets; alerts come from Customer Events (section 8) |
| Empty parameter set | "Any other category: none yet: `parameters` is an empty object" | a `success: true` row with `{}` becomes a reading with no values; the poll writes `latest_packet` (empty values) and a `packet` row for each new `data.time` | Not wrong (the reading time is real, and freshness shows), but it would store an empty history row per reading for up to 52 of 74 assets (the five categories with no parameter set; no bulk rows are recorded for them yet, so whether they return `success: true` with `{}` or `success: false` is not known). **Q86** |
| gzip | `Accept-Encoding: gzip` gives a compressed body above 1 KiB; private, not cacheable | `http.ts` sends `Accept-Encoding: gzip`; Node `fetch` (undici) decodes it; the 50 MB cap (`MAX_RESPONSE_BYTES`) counts decoded bytes | None. No test covers a gzip-encoded response (tests use a fake `fetch`). Proposal: one test with a local HTTP server that sends a gzip body (XS) |
| 422 `PAGE_RESPONSE_TOO_LARGE` | "Don't retry the same request unchanged. In fleet mode, halve the limit and resume from the same point; in id mode, split the ID list into two requests. A 422 doesn't count against your quota." `new_limit = max(1, floor(old_limit / 2))`, `resume_page = floor(((old_page - 1) * old_limit) / new_limit) + 1` | `api.ts` `walkFleet`: the same two formulas exactly; fails at limit 1; stores the learned size in `integration.cursor` and tries 500 again after 24 h. `idChunk`: splits in two recursively; fails at one id. Credits 0 for a 422 | **Matches.** One robustness gap: halving runs only when `error.code === 'PAGE_RESPONSE_TOO_LARGE'`. The 21 Oct reference no longer documents the error body (section 11). If the body changes, a 422 becomes a hard failure. Proposal: treat **any 422 from bulk** as "page too large" (it is the only 422 the reference lists), and log the code |
| 504 | "An internal call timed out" | retried with backoff (5xx) | None |
| Byte bound for 422 | not given | Q13 open | Q13 stays open |

## 7. New: List Sites (`GET /v4/orgs/{orgId}/sites`)

**What it gives:** `id` (string; numeric as a string or a UUID; equals `site_id` in List Assets), `name`, `category_id` and `category_name` (the **site type**), `latitude` and `longitude` (null when not recorded; never placeholders; both or neither). Newest first. `page`, `limit` 1–1,000 (default 20). Deleted sites are never listed. It needs the **sites read permission**: without it, 403. Rate limit 60 per minute per key and organisation. **No state, district, emirate, address, client, consultant or PM field** (Q2, Q18 and Q44 stay with admins).

**How Nexus handles sites today (ADR 0012, `07` §6, S3-02):**

- Sites are seen only through the assets: the distinct `site_id` / `site_name` pairs of the List Assets walk. `SiteLinker` resolves each one (identity link, exact name match, or create when the setting allows), then places assets.
- `SourceConnector.listSites?()` exists but is unused. Its comment, "DATOMS has none: sites come in the bulk rows", is wrong now (`packages/connectors/core/src/connector.ts`).
- `SourceSite` already has `externalId`, `name`, `latitude`, `longitude`, `state` and `district` (`types.ts`).

**How List Sites would improve linking:**

1. **Sites without assets appear.** An admin can link a DATOMS site to its project before any device is installed. Today the site becomes visible only when the first asset reports it.
2. **The site record is the source of the site name.** Today the name is taken from whichever asset carries it; the site list gives one name per id.
3. **Site positions** could feed project coordinates on a `created` link (`feeds_fields = true`), or sit in `project_source.source_payload` for comparison on admin links (ADR 0012 §4.4: "per-field ownership … is decided when the DATOMS site fields are mapped").
   - Projects are admin-entered today and their positions are shown on the portfolio map (Q62: keep them).
   - Whether a DATOMS site position may replace or prefill an admin position is **Q79**.
4. **Site type** (`category_name`, for example "Water Treatment Plant" in the sample) could fill `project_type` on created links. That is part of **Q79** too.
5. **Retiring sites safely** follows the asset rule ("later, a site", `07` §6): complete walk (`seen = pagination.total`), 2 consecutive misses, at most 5% per sync. A deleted site is never listed, so its link's `last_seen_at` stops moving.

**Privacy (Q55).**

- Site positions are already shown as admin-entered project positions, so they are less sensitive than equipment or vehicle GPS. Q55 still asks how Innovo classifies site coordinates, so **Q79** asks it again for DATOMS site positions.
- Recording fixtures must round them like asset positions. **One bug to avoid:** `redactFixtureCoordinates` (`mapping.ts`) treats any row with `latitude` as an asset row and nulls it when `category_id` is in the withheld list. Site `category_id` is a **site type**, a different id space, so site 67 or 98 would be nulled by mistake. Site bodies need their own redaction path in `packages/datoms-client/scripts/record.ts`.

**Cost:** one call per 1,000 sites, hourly with the catalogue sync (Innovo has one site today). It goes in its own 60 per minute window and spends no credits.

**Failure handling:** a 403 because the key lacks the sites permission must **not** trip `DatomsAuthGate`, which pauses every DATOMS job for 15 minutes (`apps/worker/src/jobs/datoms-auth-gate.ts`). The same applies to events (section 8). Proposal: the gate pauses only on 401, or on a 403 from List Assets or bulk. A 403 from sites or events disables only that feature, with a health warning (`sites_forbidden`, `events_forbidden`).

## 8. New: Customer Events

### 8.1 What the reference gives

- **Endpoints:** `GET /events` (the organisation's events in a window, newest first), `GET /assets/{assetId}/events`, `GET /sites/{siteId}/events` (the site's own events plus the events of assets that were at that site when the event happened) and `GET /events/{eventId}`.
- **Query** (lists): `from` (default: start of today in the organisation's timezone, **India time if none is set**; must include a timezone), `to` (default now), `category` (comma list of `activity`, `fault`, `maintenance`, `violation`), `page`, `limit` 1–1,000 (default 20). Filters and sorts on `generated_at`.
  - At most **31 days per call**, within the last **365 days**. "Use windows of 7 days or less": a first request covering 31 days can time out (504).
  - `pagination.total` is capped at 100,000 (`total_capped`), and pages must start within the first 100,000 events.
  - A repeated known parameter gives 400.
- **Event object** (every key always present; times ISO 8601 UTC with milliseconds):
  - `id`: text, 1–64 characters.
  - `category`: `activity`, `fault`, `maintenance` or `violation`; "more values may be added".
  - `trigger_type`: `violation` when the condition started, `revocation` when it cleared; more values may be added.
  - `entity_type` (`asset` or `site`) and `entity_id`.
  - `generated_at`: when it happened, from the triggering reading.
  - `recorded_at`: when DATOMS recorded it; **can be later than `generated_at`** when data arrives late.
  - `rule_template_name`: string or null.
  - `message`: string; "" if none.
  - `rule_params`: array of `{ param, value, operator (gt, lt, eq or null), threshold, unit }`. It is `[]` for faults, DG on/off and offline/online today. "Always loop over `rule_params`."
- **Semantics:** an event "never changes after it is recorded". A condition that starts and clears gives **two** events. "These are the events behind the notifications on the Datoms platform."
- **Visibility and retention:** events of assets and sites the organisation owns now (active or deactivated). Events of an asset moved to another customer are visible to neither organisation. Kept for **365 days**.
- **Limits:** one quota per key and organisation, shared by all four endpoints: **30 / 5 min, 300 / 1 h, 4,000 / 24 h; at most 2 requests at once**. Needs the **`events_read`** permission (else 403).
- **"The list endpoints are for browsing and reports. They are not designed for keeping a complete copy of every event; a feed for that purpose is coming."**

### 8.2 What it means for ADR 0010 and ADR 0014

- **ADR 0010** assumed that alerts would arrive in the bulk rows, so it decided "no separate events-sync job". It also said that a dedicated events feed "would need a new ADR". The bulk response has no alert field, and the reference says bulk "doesn't return events produced between polls". Using Customer Events therefore needs **a new ADR (proposed ADR 0015: DATOMS Customer Events as the alert source)**. It amends ADR 0010 and names the endpoint and its cost.
- **ADR 0014** decided "do not build" for R-40, R-41, S6-04 and S6-08 (and dropped "alerts" from R-23, R-33 and S4-07, plus `event.created` in S4-02). The only reason given was "No alert, event or severity field in the bulk rows or the Asset List". ADR 0014 item 8 says a feature that needs new mapping "is a new backlog task once the data exists".
  - The data exists now, so under Ahmed's own rule ("If anything we can extract from the API, make it appear") Notifications should come back.
  - It is still a scope change, so it is asked, not assumed: **Q76**.
  - Two things the API still does not supply: **severity** (DATOMS has `category` and `trigger_type`, no severity) and **acknowledgement or "cleared" state** (each start and clear is its own immutable event).
- **The `events.*` tables were kept** (ADR 0014: "stay, unused (no migration)"). `events.event` already fits: `occurred_at`, `external_id`, `category`, `severity`, `title`, `message`, `source_state`, `payload`, `project_id`, `asset_id`, unique (`source_system`, `external_id`, `occurred_at`). `nexus_worker` already has `INSERT` on it (`db/roles.sql:137`). The read-state tables and the `events.read` permission are seeded. **No schema migration is needed to store events.**

### 8.3 Hard rule 1: DATOMS's events, shown as reported

These are DATOMS's own events, raised by DATOMS alert rules. Nexus does not create them, set thresholds or decide that something is an alarm. Rules for the feature:

- Show `category`, `trigger_type`, `generated_at` (Asia/Dubai), `recorded_at`, `rule_template_name`, `message` and every `rule_params` element (`param`, `value`, `operator`, `threshold`, `unit`) exactly as reported. Show unknown categories and trigger types as the raw text. The thresholds shown are DATOMS rule thresholds, not Nexus thresholds.
- **No Nexus severity.** `events.event.severity` stays null. Colour or filter by DATOMS `category` only, through data (a seeded map like `status_map`), not code.
- **No Nexus-made state.** Do not pair a `violation` with a later `revocation` into an "active alarm" or a duration. That would be a derived value. Show both rows as reported (Q76 option c asks whether a pairing view is wanted).
- `rule_params[].param` keys are DATOMS parameter keys. Show their names through `telemetry.parameter` per source type (ADR 0011) when known, otherwise the raw key.
- Position privacy (Q55, Q71): if a rule ever watches a position key (`LOCATION_PARAMETER_KEYS`) on a withheld category, drop that element's value as the poll does for `lat` / `long`.

### 8.4 Sketch of a phase-1 events feature

**Worker (the only caller; hard rule 4):**

1. `packages/datoms-client`:
   - `GET /events` only: `listEvents(from, to, page, limit=1000)`, plus `ENDPOINT_EVENTS`.
   - zod schemas for the list and the event object in `mapping.ts`. Unknown `category` or `trigger_type` values pass through. `message` and names are cleaned with `sanitizeText` (absent when too long, never cut). `rule_params` is validated per element.
   - Budget group `events` (section 5.2).
   - The per-asset, per-site and single-event paths are CLI-only, behind a guard like `data/latest`.
2. `packages/connectors/core`: an optional `SourceConnector.readEvents?(window, options): AsyncIterable<SourceEventBatch>`. Extend `SourceAlert` with `category`, `triggerType`, `entityType`, `entityExternalId`, `recordedAt`, `ruleName` and `ruleParams`, or add a `SourceEvent` type. The coming DATOMS feed can then replace the list endpoint inside the connector with no worker or API change.
3. `apps/worker` job `events-sync` (leader only, no overlap, `sync_run.job = 'events_sync'`):
   - **Every `events.poll_interval_seconds` (proposed 60):** read `from = max(cursor.lastTo − events.lookback_minutes (proposed 15), now − 7 d)`, `to = now`, `limit = 1000`, every page until `page ≥ total_pages`. If `total_capped`, split the window. The lookback catches events whose `recorded_at` is later than `generated_at`. Save `window.to` in `integration.cursor` (`events_sync`).
   - **Hourly:** one sweep of the last 24 h, which catches events recorded up to a day late.
   - **After an outage:** catch up in windows of at most 7 days back to the cursor (at most `events.backfill_days`, proposed 7; DATOMS allows 31 per call and keeps 365 days).
   - **Write:** `INSERT INTO events.event … ON CONFLICT (source_system, external_id, occurred_at) DO NOTHING` (events never change, so no update and no new grant).
     - `occurred_at` = `generated_at`, `external_id` = `id`, `category` as reported, `severity` NULL, `title` = `rule_template_name` when present else `message`, `message` = `message`, `source_state` = `trigger_type`, `cleared_at` NULL.
     - `payload` = `{ entity_type, entity_id, recorded_at, rule_template_name, rule_params }`.
     - `asset_id` and `project_id` are resolved at ingest: an asset event takes the asset's current project; a site event takes the project of the site's active `core.project_source` link (ADR 0012: events keep the project they were written with).
   - **Unknown asset or site:** skip and count (`unknownEntities`), then request an early catalogue sync. The next sweep writes the event once the catalogue knows it.
   - Events older than the oldest `events.event` partition are skipped and reported (like `history_skipped`).
   - After each run, publish a slim `event.created` per project group (ids, category, time), chunked under 1 MB, never to `portfolio` (`docs/10`).
4. **403 (no `events_read`)** disables only this job, with a health warning (section 7, "Failure handling").

**API and web (hard rule 4: users never cause DATOMS calls):**

- The `docs/10` endpoints already specified and marked "not built": `GET /v1/events` (scoped, paged, filters project, asset, category, from, to, unread), `POST /v1/events/read`, `GET /v1/events/unread-count`. All read `events.event` and the read-state tables under `withProjectScope` and `events.read`.
- The web brings back the Notifications nav item, the route and the header bell (S6-08), plus "recent DATOMS events" on the device card and side panel (R-23, R-33, S4-07, S6-07). New events arrive through Web PubSub, never through a call from the browser or the API to DATOMS.
- **Call volume is fixed by the schedule** (one poll a minute plus an hourly sweep), whatever the number of users or open bells.

### 8.5 Polling cost against the events limits

| Plan (share 1.0, prod) | Calls / 5 min | Calls / 1 h | Calls / 24 h | Against 30 / 300 / 4,000 |
|---|---|---|---|---|
| Poll every 60 s, 1 page | 5 | 60 | 1,440 | 17% / 20% / 36% |
| + hourly 24 h sweep, 1 to 3 pages | +0 to 3 (one burst an hour) | +1 to 3 | +24 to 72 | worst 5 min: 8 of 30 (27%) |
| **Total (typical)** | ≤ 8 | ≤ 63 | ≤ 1,512 | ≤ 27% / 21% / 38% |
| Poll every 30 s | 10 | 120 | 2,880 | 33% / 40% / 72%: too close to the 80% slow-down once paging and retries are added; not recommended |

- More than 1,000 events in one poll window means more pages. The 24 h cap allows about 2.7 calls per minute on average, so a burst of a few thousand events is absorbed.
- **Dev (share 0.1):** caps 3 / 30 / 400. A 60 s poll (1,440 a day) does not fit. Poll every 600 s (144 a day, 36%) or disable it outside prod (`events.enabled`).
- **Quota scope:** the events quota is "per API key and organization", unlike the org-wide bulk credits. If dev and prod use different keys, each has its own events quota. If they share a key, they share it. Ask DATOMS (**Q81**).
- **Concurrency:** the worker runs one events request at a time. A CLI run with the same key at the same moment could get a 429 (two at once is the maximum), which is harmless.
- **Completeness:** the reference warns the lists are "not designed for keeping a complete copy". The lookback and the hourly sweep catch late events up to 24 h. Anything later is missed until the promised feed exists. ADR 0015 should state this, and the UI should not claim a complete history. **Q81** asks DATOMS whether a 60 s poll of `/events` is acceptable use, and when the feed comes.

## 9. Parameters: Appendix A against `datoms-parameters.md`, the seed and the energy list

The diff was made key by key (script output, 2026-12-04):

| Category | Appendix A | `datoms-parameters.md` / seed | Added | Removed | Renamed keys |
|---|---|---|---|---|---|
| DG Set (18) | 103 | 103 | 0 | 0 | 0 |
| Fuel Tank (71) | 4 | 4 | 0 | 0 | 0 |
| AC Sub-Meter (79) | 34 | 34 | 0 | 0 | 0 |
| Solar Inverter (93) | 23 | 23 | 0 | 0 | 0 |

**Label and unit differences (the only ones):**

| Category | Key | List (12 Oct) and seed | Appendix A (21 Oct) | Effect |
|---|---|---|---|---|
| DG Set | `fuel_filling_start_time`, `fuel_filling_end_time`, `fuel_drain_start_time`, `fuel_drain_end_time` | "Fuel Filling Start Time" (etc.), unit blank | the same label **plus** "Whole Unix seconds; millisecond inputs are converted. Zero is preserved"; type integer | Label unchanged; the note is a description. These values are Unix seconds; `0` is a real value (no event), not 1970-01-01 |
| DG Set | `calculated_idle_hour` | "Idle Run Hour", unit **`Sec`** | "Idle Run Hour (sec). Integer seconds; no hours conversion", unit **blank**, type integer | The seed's `Sec` is right in meaning (keep it). Despite the key name, the value is seconds, not hours |
| Solar Inverter | `mpow_r`, `mpow_y`, `mpow_b` | "AC  L1 Active Power" (two spaces) | "AC L1 Active Power" (one space) | Cosmetic. It may be a text-extraction artefact; optional seed tidy |

**Data types (part of Q22):** 17 DG Set keys are `integer`: `mc_st`, `dg_lock_status`, `is_moving`, `no_of_trips`, `gt_under_fault`, `gt_availability`, `com_shtdn_st`, `com_elec_trip_st`, `com_warn_st`, `com_notificatn_st`, `under_maintenance`, the four fuel `*_time` keys, `no_of_estops` and `calculated_idle_hour`. Every other key in all four categories is `number`. There are **no text or boolean parameters**.

- `telemetry.parameter.data_type` allows `number`, `text`, `boolean` and `json`, and defaults to `number`. Both types map to `number`, which is right. **No seed or schema change is needed.**
- Decimals are rounded to at most 4 places by DATOMS.
- The flags (Q65) are integers. What each integer means is still not given.

**Timestamp notes:**

- `data.time` is ISO 8601 UTC (as mapped).
- The four fuel-event `*_time` keys are integer Unix seconds inside `parameters`, and `calculated_idle_hour` is integer seconds. Nexus stores and shows them as numbers today, for example `1760000000`, which is unreadable.
- Showing them as a Dubai date-time, or as h:mm, changes the format, not the value, but it needs a per-parameter display hint in data, not a key list in code (hard rule 3). `0` must show as `0`, never as 1970. **Q84.**

**The energy list (migration `0010_energy_parameters.sql`, Q60):** all 30 approved (category, key) pairs are in Appendix A with the same labels and units. **No change.**

**Other categories:** "none yet: parameters is an empty object" (Q51, Q63 and section 6).

**Proposed update to `datoms-parameters.md` and the seed header:** say that Appendix A of the 21 Oct reference confirms the list and gives the types. No row changes, except the optional Solar label spacing.

## 10. Asset info by category against the nameplate mapping (Q67)

Fixture `assets-list-page1.json` (2026-10-22) against the reference table:

| Category (id) | Keys in the fixture after make, model, sl_no | Reference | Match |
|---|---|---|---|
| DG Set (18) | `engine_sl_no`, `kva`, `capacity`, `phase`, `power_factor`, `commissioning_date`, `emission_norm`, `battery_voltage`, `alternator_sl_no`, `panel_sl_no`, `warranty_exp_date`, `amf`, `engine_model`, `engine_make`, `alias_name`, `no_of_poles` | same keys, same order; `capacity` = fuel tank (L); `battery_voltage` (V) | Yes |
| Fuel Tank (71) | `capacity` | `capacity` (L) | Yes |
| AC Sub-Meter (79) | `max_current` | `max_current` (A) | Yes |
| Solar Inverter (93) | `phase`, `capacity`, `capacity_unit`, `rated_current`, `load_power_factor`, `system_capacity_kwp` | same; `capacity_unit` is KVA or VA; `rated_current` A per phase; `system_capacity_kwp` kWp | Yes |
| Car (67) | none | "other listed": none | Yes |
| Tower Crane (135), Construction Equipment (133), Bus (132), Truck (98) | `kva`, `capacity` | not listed, so "Any other: default `kva`, `capacity`" | Yes |

**Effects on the Q67 typed columns (`NAMEPLATE_COLUMN_KEYS`, `mapNameplateColumns`):**

- **The mapping is right and needs no change.** `make`, `model`, `sl_no`, `kva` and `capacity` exist in every category the fleet has, as the code assumes.
- **Types:** the reference says ratings, capacities, power factors, `kva`, `power`, `current`, `max_current`, `battery_voltage` and `no_of_poles` are **numbers**. Every other key is a string. The 16 Sep PDF showed `kva` and `capacity` as strings (`"500"`, `"990"`). `mapNameplateNumber` accepts both a JSON number and a strictly numeric string, so both forms work.
- **`capacity` means different things per category:** litres of fuel for DG Set and Fuel Tank, a rating in `capacity_unit` (KVA or VA) for Solar Inverter, an unstated unit for Elevator and the default categories. `core.asset.capacity` is text with no unit (`07` §2.1: "the unit is not stated"). Showing a unit next to it, or next to any other nameplate key, needs a small per-(category, key) label and unit list in data, seeded from this table, like `telemetry.parameter` (**Q85**). The values must never be compared or summed across categories; Nexus does neither.
- `system_capacity_kwp` (kWp) correctly stays out of `capacity`.
- Enumerations are shown as reported: `phase` single or three, `amf` enable or disable, `emission_norm` CPCB II or CPCB IV. Dates are strings, "typically YYYY-MM-DD", and are shown as reported.
- New categories in the table (Battery, Solar System, Gas Genset, Elevator, Solar Pump, UPS, Motor and others) need no code: their keys stay in `asset_info` and appear in `nameplate.info`.

## 11. Error codes and envelopes

| Status | Code in the 21 Oct reference | Seen live / in Nexus | Nexus handling (`api.ts` `errorKind`, `retry.ts`) | Gap |
|---|---|---|---|---|
| 400 | `VALIDATION_ERROR` (list: page, limit, `lifecycle_status`; bulk: modes, ids, unknown field, not JSON; sites; events: ids, window, category, repeated parameter, page beyond 100,000) | — | kind `validation`, never retried, alert | None |
| 401 | **`UNAUTHORIZED`** "Missing or invalid API key" | **`INVALID_TOKEN`** on `GET /assets?page=1&limit=1` (2026-12-04 key check); tests use `UNAUTHORIZED` (`test/api.test.ts:358`) | by **status**, not code: kind `auth`, never retried, `DatomsAuthGate` pauses every job 15 min | Behaviour is right for both codes. Add an `INVALID_TOKEN` test case; record in `07` that the code can differ from the reference (**Q83**) |
| 403 | `FORBIDDEN`: org mismatch, or the key lacks the endpoint's permission (assets read, `bulk_latest_telemetry_read`, sites read, `events_read`) | — | kind `auth`; the shared gate pauses every job | Per-endpoint permissions make the shared pause too wide once sites or events exist (section 7) |
| 404 | `NOT_FOUND`, `NO_DATA` (per-asset latest); `NOT_FOUND` (events: missing, invisible or **expired**) | — | CLI only today | Events: the single-event path is not used by the product |
| 422 | `PAGE_RESPONSE_TOO_LARGE` (bulk) | — | halving keyed on the **code** | Halve on any bulk 422 (section 6) |
| 429 | `RATE_LIMIT_EXCEEDED` | — | Retry-After, global pause | Pause per group (section 5) |
| 502 | `BAD_GATEWAY` | — | backoff | None |
| 503 | `SERVICE_UNAVAILABLE`; on List Assets also "latest readings can't be read", with Retry-After | — | backoff, Retry-After ignored | Honour Retry-After (section 5) |
| 504 | `GATEWAY_TIMEOUT` (bulk; events: "use a shorter window") | — | backoff | Events: shrink the window to 7 days or less, then retry |

**Envelope.**

- The 16 Sep PDF documented `{ "success": false, "status": "failure", "error": { "code", "message" } }`. The 21 Oct reference shows no error body.
- `http.ts` keeps `error.code` only when it matches `^[A-Z0-9_]{1,64}$` and never copies the message, which is right.
- Everything except the 422 halving is keyed on the HTTP status, so a changed envelope only loses the logged code and the 422 code check. **Q83** asks DATOMS to confirm the body and the full code list, including `INVALID_TOKEN`.

## 12. Docs and decisions affected, and existing questions this answers

**ADRs and docs:**

| Item | What changes |
|---|---|
| ADR 0010 | Its premise ("everything in the portal is in the bulk response") is contradicted by the reference: bulk rows have only the parameter set. Telemetry stays bulk-only, which is unchanged and right. Status, site link and position already come from List Assets (S3-03 decision). Sites would come from List Sites and alerts from Customer Events. **Proposed ADR 0015** records this and amends ADR 0010's "no separate events-sync job" |
| ADR 0005 | Facts: the 30-day cap is gone; quotas per key and organisation. The conclusion stands (section 5.2) |
| ADR 0012 | Sites as records (List Sites); per-field ownership of site position and type (§4.4 "decided when the DATOMS site fields are mapped"). Needs a short amendment or ADR once Q79 is answered |
| ADR 0013 | Q8 answered: DATOMS's own rule is "no reading within the offline timeout (300 s default)", which equals `display.stale_after_seconds`. No rule change. The "Offline" label clash (4.3 point 4) |
| ADR 0014 | Notifications removal reason no longer holds (section 8.2). Update if Q76 says yes; re-run `api-availability.md` (R-23, R-33, R-40, R-41, S4-02, S4-07, S6-04, S6-07, S6-08, C5) |
| `docs/07` | §1 (auth: "API key"; per-endpoint permissions), §2.1 (fields, `lifecycle_status`, status rules, per key), §2.3 (fleet = active, F includes inactive, no 30-day cap, empty parameter sets), §3.2 to §3.6 (Q21 and Q22 status), §4 items 2, 4, 16, 20, new §2.4 sites and §2.5 events, §5 jobs |
| `docs/scope/api-availability.md` | §2 source table (List Sites, Customer Events), §3 to §5 rows above, §6 counts |
| `docs/10` | events endpoints and `event.created` back from "not built" if Q76 says yes |
| `docs/12` | §0 credit note (30-day cap) |
| `packages/connectors/core/src/connector.ts` | `listSites?()` comment ("DATOMS has none: sites come in the bulk rows") is wrong |
| `CLAUDE.md` | "Where things are" points at `docs/source/datoms-api-v4.pdf`; the current copy is `datoms-api-v4.md` (from the 21 Oct PDF). Agents do not edit `CLAUDE.md`; Ahmed may update the line |

**Existing open questions (proposed status; not edited in this change):**

| Q | Proposed status after the 21 Oct reference |
|---|---|
| Q1 | **Answered:** status, site link and position are on List Assets; site records on List Sites; alerts in Customer Events |
| Q5, Q14 | DATOMS has no monthly rate limit. The contract allowance is still a business question (open) |
| Q6 | No streaming or webhooks. An events "feed … is coming" (Q81). Open |
| Q7 | The key is invalid (401 `INVALID_TOKEN`, 2026-12-04). The new key needs the permissions in Q77 |
| Q8 | **Answered:** "a reading is recent if it is no older than the asset's offline timeout (300 seconds unless set otherwise)"; `offline` vs `disconnected` by device state. Settings already match. Per-asset timeouts: Q82 |
| Q10 | (a) Bulk credits: one org-wide pool for both modes. Request limits and the events quota are per key and organisation. (b) Open |
| Q11 | **Answered:** "An asset's ID never changes." |
| Q12 | No history endpoint in v4. Open |
| Q13 | The byte bound is still not given. Open |
| Q21 | **Answered by the reference** for field names. Record new fixtures (list, sites, events) once a valid key exists |
| Q22 | **Mostly answered:** field names (List Assets, List Sites, events), data types (Appendix A). Alerts: Customer Events. Bulk alerts never come. Open only for the meaning of integer flags (Q65) |
| Q33, Q51, Q63 | Partly answered: categories other than 18, 71, 79 and 93 have **no parameters yet** (`{}`) and **no status** (null). Timeline in Q82 |
| Q40 | **Answered:** `active` or `inactive`; fleet mode returns active only (so inactive assets cost no credits in fleet mode; credits are counted per row returned); id mode serves both; F counts both. Follow-up Q80 |
| Q41 | Partly: DATOMS selects the parameter set and asset info by `category_id`. Stability is not stated. Open |
| Q42 | **Answered:** "A missing or invalid reading is null." Every key of the category's set is always present |
| Q47 | **Answered:** the status values per category (4.3). Alarms: Customer Events (Q76) |
| Q49 | Frozen assets will show DATOMS `offline` or `disconnected` (from 300 s). Why they are frozen is still open |
| Q54 | Recommendation: 60 s (4.3) |
| Q55 | List positions are the **live GPS** of the latest reading. Site positions now exist too (Q79) |
| Q65 | Partly: the flags are integers; "faults reported by the equipment arrive as fault events" in Customer Events |

## 13. Proposals per gap

Effort: XS under half a day, S about 1 day, M 2 to 3 days, L 4 to 6 days. "Ahmed" means a decision is needed before building.

| # | Gap | Proposed change | Effort | Files | Migration | ADR | Decision |
|---|---|---|---|---|---|---|---|
| P1 | 30-day credit window no longer exists | Remove `30d` from `CREDIT_WINDOWS`; keep the monthly allowance window; fix the comments | XS | `datoms-client/src/budget.ts`; 4 tests (5.2) | No | No (ADR 0005 facts updated) | No |
| P2 | Limits are per key and organisation | Wording in code comments, the setting description and `docs/07` | XS | `budget.ts`, `client.ts`, `packages/datoms-client/scripts/live.ts`, `asset-state.job.ts`, `docs/07`, setting description | Yes (description only; can ride with P5) | No | No |
| P3 | A 429 on one endpoint pauses all | `blockedUntil` per `CallGroup`; restore per group | S | `budget.ts`, `api.ts`, `apps/worker/src/budget/api-call-store.ts`, tests | No | No | No |
| P4 | Retry-After ignored on 503 | Use Retry-After on 503 when present (max with backoff, 120 s cap) | XS | `retry.ts`, `test/retry.test.ts` | No | No | No |
| P5 | Status read every 300 s misses short states | `poll.asset_list_interval_seconds` = 60 | XS | new migration, `db/schema.sql`, `docs/07` §3.6 and §5, `api-availability.md` R-22, N-03 | Yes | No | **Ahmed (Q54)** |
| P6 | Documented labels not in `status_map` | Seed the five DATOMS labels into `telemetry.status_map`; optionally rename the Nexus "Offline" freshness label in the UI | XS (seed) + XS (UI text) | new migration, `db/schema.sql`, `apps/web` label text, `docs/11` | Yes | No | **Ahmed (Q78)** |
| P7 | 422 halving depends on the error code | Halve on any bulk 422; log the code | XS | `api.ts`, `test/api.test.ts` | No | No | No |
| P8 | `INVALID_TOKEN` not covered | Test both 401 codes; `07` §1 note | XS | `test/api.test.ts`, `docs/07` | No | No | No (Q83 to DATOMS) |
| P9 | `orgId` not validated | Reject a non-numeric `DATOMS_ORG_ID` at load | XS | `config.ts`, `test/security.test.ts` | No | No | No |
| P10 | Body shape and gzip not pinned by tests | Exact-keys test for both bodies; gzip test with a local server | XS | `datoms-client/test/` | No | No | No |
| P11 | Deactivated assets get retired | Walk with `lifecycle_status=all`; retire only what is missing from it; keep inactive with its label | S | `mapping.ts` (`assetListQuery`), `api.ts`, `connectors/datoms`, `connectors/core/src/catalogue/sync.ts`, `docs/07` §6, tests, fixture | No | No (`07` §6 rule change) | **Ahmed (Q80)** |
| P12 | Customer Events not read | Client endpoint, zod mapping, `events` budget group, connector `readEvents`, worker `events-sync` job, writes to `events.event`, push `event.created`, settings `events.enabled`, `events.poll_interval_seconds`, `events.lookback_minutes`, `events.backfill_days` | L | `datoms-client/src/{api,client,mapping,budget}.ts`, `connectors/core/src/{connector,types}.ts`, `connectors/datoms/src/connector.ts`, `apps/worker/src/jobs/events-sync.job.ts` (new), `apps/worker/src/events/` (new), `api-call-store.ts`, `packages/shared` (details schema), fixtures (synthetic from the PDF sample until a key exists), `docs/07`, `docs/06` §4 | Yes (settings rows only) | **Yes: ADR 0015** | **Ahmed (Q76); DATOMS (Q77, Q81)** |
| P13 | Notifications removed | `GET /v1/events`, `POST /v1/events/read`, `GET /v1/events/unread-count`; bell, list and filters; nav item and route; recent events on the device card and side panel | L | `apps/api/src/modules/events/` (new), OpenAPI, `apps/web` (S6-08 scope), `docs/10`, `docs/11`, `docs/02` R-40 and R-41, `api-availability.md` | No (tables and permission exist) | ADR 0015 + ADR 0014 update | **Ahmed (Q76)** |
| P14 | Auth pause too wide for permission-scoped endpoints | `DatomsAuthGate` pauses all jobs only on 401 or a 403 from List Assets or bulk; a 403 from sites or events disables only that job and raises a health warning | S | `apps/worker/src/jobs/datoms-auth-gate.ts`, the jobs, `api.ts` (endpoint on the error), tests | No | No | No |
| P15 | List Sites not read | Client `listSites` (zod), `sites` budget group, connector `listSites`, catalogue sync walks sites, `SiteLinker` uses site records (also sites without assets), site type and position in `project_source.source_payload`, safe site retirement, fixture redaction path for sites | M | `datoms-client/src/{api,client,mapping,budget}.ts`, `packages/datoms-client/scripts/record.ts`, `connectors/core` (`connector.ts` comment, `SourceSite`), `connectors/datoms`, `apps/worker/src/linking/site-linker.ts`, `catalogue/`, `docs/07` §6, ADR 0012 | No (payload is jsonb), unless Q79 asks for new project columns | ADR 0012 amendment | **Ahmed / Innovo (Q79, Q55); DATOMS key permission (Q77)** |
| P16 | Feeding project position or type from sites | Only for `created` links with `feeds_fields`, per Q79 | S | `site-linker.ts`, `docs/07` §6 | Maybe | ADR 0012 amendment | **Ahmed (Q79)** |
| P17 | Unreadable time-valued parameters | A display hint per parameter in data (for example `telemetry.parameter.display_format` = `unix_seconds` or `duration_seconds`), seeded for the five keys; the web formats, and shows `0` as `0` | S | new migration, `db/schema.sql`, `db/seeds/datoms-parameters.sql`, API parameter DTO, `apps/web` value formatter, `docs/11` | Yes | No | **Ahmed (Q84)** |
| P18 | Nameplate units unknown in UI | Seed a small (category, key) → label and unit list from the reference table; show it next to nameplate values | M | new migration (table or settings), API nameplate DTO, `apps/web` device card and tables | Yes | No | **Ahmed (Q85)** |
| P19 | Empty parameter sets write empty packets | Option: write `latest_packet` (time only) but skip the `packet` history row when a reading has no keys | XS | `apps/worker/src/poll/poll-store.ts`, tests | No | No | **Ahmed (Q86)** |
| P20 | Docs and questions out of date | Rewrite `docs/07` §1–§3 and §5–§6 against the 21 Oct reference; ADR 0005, 0010 and 0013 notes; re-run `api-availability.md`; mark Q1, Q8, Q11, Q21, Q22, Q40, Q42 and Q47 answered (section 12); fix the `connector.ts` comment; parameter list note (section 9) | S | `docs/07`, `docs/adr/0005`, `0010`, `0013`, `docs/scope/api-availability.md`, `docs/12`, `docs/open-questions.md`, `docs/source/datoms-parameters.md`, `db/seeds/datoms-parameters.sql` (header comment) | No | Notes only | No |
| P21 | Per-asset and per-site events paths reachable by the product | Guard them like `data/latest` (CLI only) and extend `test/boundaries.test.ts` | XS | `http.ts`, `test/boundaries.test.ts` | No | No | No |

## 14. Proposed backlog tasks, ordered by value

| Order | Task (proposed id and title) | Contains | Effort | Blocked by |
|---|---|---|---|---|
| 1 | **D21-01 DATOMS limits and client robustness (21 Oct reference)** | P1, P2 (code and docs part), P3, P4, P7, P8, P9, P10, P21, plus the `docs/07` §2 and §4 facts they touch (rule 11: docs in the same PR) | S to M (1.5 days) | Nothing |
| 2 | **D21-02 Status labels and 60 s status cadence** | P5, P6, the P2 setting description; `docs/07` §3.6, §5; `api-availability.md` R-22, N-03, C12 | S | Q54, Q78 |
| 3 | **D21-03 DATOMS Customer Events ingest (ADR 0015)** | ADR 0015, P12, P14 | L | Q76, Q77, Q81 (and a valid key for live checks; fixtures until then) |
| 4 | **D21-04 Notifications back: API, bell, list, device card events** (reopens S6-04 API part, S6-07 events, S6-08, S4-02 `event.created`) | P13 | L | D21-03, Q76 |
| 5 | **D21-05 Docs refresh against the 21 Oct reference** | P20 (whatever D21-01 to D21-04 have not already changed) | S | Nothing. Can run first if the code tasks wait for decisions |
| 6 | **D21-06 DATOMS List Sites in the catalogue and linking** | P15, P16 | M | Q77 (sites permission), Q79, Q55 |
| 7 | **D21-07 Keep deactivated assets (`lifecycle_status=all`)** | P11 | S | Q80 |
| 8 | **D21-08 Readable time-valued parameters** | P17, the section 9 seed note | S | Q84 |
| 9 | **D21-09 Nameplate labels and units** | P18 | M | Q85 |
| 10 | **D21-10 Empty parameter sets** | P19 | XS | Q86 |

Notes:

- D21-01 and D21-05 need no decision. Doing them first removes the wrong facts ("per IP", the 30-day cap) before other agents copy them.
- D21-03 and D21-04 have the highest user value (R-40, R-41 and alerts on R-23 and R-33 are back) but need Ahmed's yes and the `events_read` permission on the new key.
- The provisional key is invalid, so no task can be checked live now. Every task above can be built and tested on fixtures (CLAUDE.md, ADR 0005). Fixtures for sites and events would be made from the PDF samples, marked synthetic, and replaced by recordings once a key exists.

### 14.1 Follow-ups from the security review of the D21 branch (2026-12-04; backlog notes, not built)

| Id | Follow-up | Notes |
|---|---|---|
| L2 | Show the per-group Retry-After pause (`blockedUntil`) on the integration-health page | Read it from `integration.api_call` (`max(at + rate_limit.retryAfterMs)` per `rate_limit.mode` group, as `ApiCallLog.loadBlocks` does) in the admin-integrations API, plus the shared schema, OpenAPI and web types. Too large for the review-fix commit |
| L3 | Per-group slow-down | `slowdownFactor()` takes the worst fraction of every window, so a busy Asset List (or, later, events) also slows the bulk poll. Slow each job by its own group's windows (credits stay shared) |
| L4 | A reactivated asset whose DATOMS site changed | When an asset flips from `inactive` back to `active` with a different `site_id`, raise a `site_changed` link to-do instead of silently keeping the old project (ADR 0012 §4.2) |
| L5 | Skip deactivated assets in id mode | Fleet mode already leaves them out; id mode (subset, per-type intervals) still asks for them at one credit each. Using the lifecycle label for poll scope needs an ADR (`06` §1) |
| L8 | Catalogue cap headroom | `MAX_CATALOGUE_ASSETS` (20,000) equals the design target; with deactivated assets now listed the walk can reach the cap and turn incomplete (nothing is retired, but nothing is retired on purpose either). Raise it with a margin, or warn at 90% |
| L9 | Precision of the 0014 down migration | The down part deletes the seeded `status_map` rows by value, so an admin row with the same value would go too, and the to-dos it closed stay closed. Record what the up part changed, or accept and document it |
| L10a | Remove the `@nexus/connectors-datoms` dependency from `apps/api` | The API must never reach DATOMS (hard rule 2); a package dependency makes that possible in code |
| L10b | A separate non-prod DATOMS key | Request limits and the events quota are per key and organisation; dev and CLI runs on the prod key share prod's request limits. Noted in ADR 0005 |

## 15. New open questions

Added to `docs/open-questions.md` with this analysis: **Q76** (bring back Notifications using Customer Events), **Q77** (new key and its permissions), **Q78** (status buckets for the documented labels and the "Offline" label clash), **Q79** (List Sites: names, positions, types and privacy), **Q80** (deactivated assets), **Q81** (events: acceptable polling, quota scope, the coming feed), **Q82** (per-asset offline timeout; status and parameters for the other categories), **Q83** (error body and codes), **Q84** (time-valued parameters), **Q85** (nameplate units), **Q86** (empty parameter sets).
