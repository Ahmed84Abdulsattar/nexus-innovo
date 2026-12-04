# Datoms Public API: Endpoint Reference (v4), markdown copy

> **Source:** `docs/source/datoms-api-v4-2026-10-21.pdf`, "Datoms Public API – Endpoint Reference, Version – v4, Last updated: 21 Oct 2026", Phoenix Robotix Pvt. Ltd., 33 pages. Received from the vendor on 2026-12-04.
> **This is the current reference.** The older PDF `docs/source/datoms-api-v4.pdf` (its cover says "Last updated: 16 Sep 2026") is kept for history only (see `docs/source/README.md`).
> A faithful read-only copy for agents, made from the PDF text. Wording, field names, limits, error codes and tables are copied as written; layout is markdown. Notes added by Nexus are marked **[Nexus note]** and are not part of the source. If this copy and the PDF disagree, the PDF wins.
> The PDF contains no API key; its samples use the placeholder `<api key>` and the example organisation ids `1000` and `3001`.
> Gap analysis against Nexus: `docs/scope/datoms-api-2026-10-21-gap.md`.

## Contents

1. [List Assets](#1-list-assets) (PDF pages 3 to 8)
2. [Get Latest Telemetry Data for an Asset](#2-get-latest-telemetry-data-for-an-asset) (pages 9 to 12)
3. [Bulk Fetch Latest Asset Telemetry](#3-bulk-fetch-latest-asset-telemetry) (pages 13 to 17)
4. [List Sites](#4-list-sites) (pages 18 to 20)
5. [Customer Events](#5-customer-events) (pages 21 to 26)
6. [Appendix A: Parameter Reference](#appendix-a-parameter-reference) (pages 27 to 33)

**Common to every endpoint**

- Base URL (Production): `https://api.datoms.io`
- Authentication: every request must be authenticated with an API key issued by Datoms, passed as a Bearer token in the `Authorization` header (`Authorization: Bearer <api key>`).
- Network access: "no IP allow-listing is needed. Every call is authenticated by your API key, so you can call from any network or cloud. If you prefer, Datoms can also restrict your key to your own source IP addresses."
- Path parameter `orgId` (string, required): "Your organization ID (numeric). Must match your API key's organization."
- Every successful response has `success: true` ("Always true for a successful response") and `status: "success"` ("Always \"success\"").
- **[Nexus note]** Unlike the 16 Sep 2026 PDF, this reference does not show the error body (the old one documented `{ "success": false, "status": "failure", "error": { "code", "message" } }`). It lists the HTTP status and `Code` per endpoint only.

---

## 1. List Assets

Returns your organization's assets, page by page. This is a plain listing: use `page` and `limit` to walk the result set. The only selector is `lifecycle_status`; there are no search, filter, sort or field-selection parameters.

By default only active assets are returned. Deleted assets are never returned. If your organization is set up as a customer group, the list also includes assets owned by its active direct member organizations (one level down, read only). An activation or deactivation can take a short moment (typically under a minute) to show here.

### Endpoint

```
GET /v4/orgs/{orgId}/assets
```

Base URL (Production): `https://api.datoms.io`
Full request URL: `https://api.datoms.io/v4/orgs/{orgId}/assets?page=1&limit=20`

### Authentication

Every request must be authenticated with an API key issued by Datoms, passed as a Bearer token in the Authorization header. The key needs read access to assets.

| Header | Required | Description |
|---|---|---|
| Authorization | Yes | Bearer `<api key>` |

Network access: as above (no IP allow-listing needed; Datoms can restrict a key to your source IPs if you prefer).

### Path Parameters

| Parameter | Type | Required | Description |
|---|---|---|---|
| orgId | string | Yes | Your organization ID (numeric). Must match your API key's organization. Example: 3001 |

### Query Parameters

| Parameter | Type | Default | Description |
|---|---|---|---|
| page | integer | 1 | Page number, starting at 1 |
| limit | integer | 20 | Items per page, 1 to 1,000 |
| lifecycle_status | string | active | `active` (default), `inactive` (deactivated only) or `all` (both) |

Unknown query parameters are ignored.

### Rate Limiting

60 calls per rolling minute, per API key and organization. Every page counts as one call, whatever its size; there is no hourly or daily cap. To refresh a large inventory, use `limit=1000`, or spread more than 60 pages across minutes.

Rate-limit headers returned: `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`; `Retry-After` on 429.

### Response — 200 OK

| Field | Type | Description |
|---|---|---|
| success | boolean | Always true for a successful response |
| status | string | Always "success" |
| data | array | The assets on the requested page |
| data[].id | string | Asset ID: the numeric Datoms ID as a string, or a UUID for an asset created without one. An asset's ID never changes. Example: 36390 |
| data[].name | string | Asset name. Example: Generator Set A |
| data[].created_at | string (date-time) | When the asset was created, ISO 8601 UTC |
| data[].lifecycle_status | string | `active`, or `inactive` (deactivated) |
| data[].category_id | integer or null | Asset category; selects the `asset_info` keys and the telemetry parameter set. Example: 18 (DG Set) |
| data[].category_name | string or null | Category name. Example: DG Set |
| data[].asset_info | object | Nameplate details for the asset's category (see below) |
| data[].site_id | string or null | The site the asset belongs to; equals an id from List Sites. null when the asset is in no site, or its site isn't visible to you |
| data[].site_name | string or null | The site's name; null whenever `site_id` is null |
| data[].latitude | number or null | Latitude, −90 to 90 (WGS 84). The GPS position in the asset's latest reading when valid, as on the Datoms map; otherwise the stored location. Placeholder positions such as (0, 0) and (−1, −1) are never returned. `latitude` and `longitude` are both set or both null; never 0 |
| data[].longitude | number or null | Longitude, −180 to 180 (WGS 84). null when not recorded; never 0 |
| data[].status | string or null | The asset's current status, as on the Datoms platform (see Status by category) |
| pagination.total | integer | Total number of matching assets |
| pagination.page | integer | Current page |
| pagination.limit | integer | Items per page |
| pagination.total_pages | integer | Total number of pages |

### Asset info by category

Every asset carries `make`, `model` and `sl_no` first, then its category's keys. Every key of the category is present; a key is null when its value isn't recorded.

| category_id | Category | Keys after make, model, sl_no |
|---|---|---|
| 18 | DG Set | `engine_sl_no`, `kva`, `capacity` (fuel tank, L), `phase`, `power_factor`, `commissioning_date`, `emission_norm`, `battery_voltage` (V), `alternator_sl_no`, `panel_sl_no`, `warranty_exp_date`, `amf`, `engine_model`, `engine_make`, `alias_name`, `no_of_poles` |
| 71 | Fuel Tank | `capacity` (L) |
| 79 | AC Sub-Meter | `max_current` (A) |
| 93 | Solar Inverter | `phase`, `capacity`, `capacity_unit` (KVA or VA), `rated_current` (A, per phase), `load_power_factor`, `system_capacity_kwp` (kWp) |
| 91 | Solar System | `system_capacity`, `system_total_voltage` |
| 92 | Battery | `rated_capacity` (Ah), `rated_voltage` (V), `pos_curr_drxn` |
| 96 | Gas Genset | `kva` |
| 99 | Exhaust Fan | `rated_power` |
| 100 | Elevator | `capacity` |
| 103 | Solar Pump | `rated_voltage`, `rated_current`, `rated_freq`, `rated_speed`, `rated_power`, `rated_power_factor` |
| 104 | MRI Machine | `comp_stat_1`, `comp_stat_2` |
| 121 | Manhole Sensor | `int_vbat_cap` (mAh), `int_vbat_rvol` (V), `comm_date` |
| 122 | UPS | `commissioning_date`, `rated_power` |
| 125 | Appliance (Single Phase) | `type`, `power` (kW), `current` (A) |
| 127 | Motor | `rated_voltage`, `rated_current`, `rated_freq`, `rated_speed`, `rated_power`, `rated_power_factor` |
| Other listed categories (below) | — | none |
| Any other | default | `kva`, `capacity` |

Other listed categories, with no keys after make, model, sl_no: 67, 69, 73, 74, 76, 77, 80, 81, 82, 83, 86, 94, 119, 129 (Car, Chest Freezer, Portable Compressor, Tanker Truck, E-Bike, DC Energy Meter, Vertical Freezer, Storage, Fuel Dispenser, Chiller, Flow Meter, Process Analyzer, Tractor, Weather Monitoring Station).

Ratings, capacities, power factors, `kva`, `power`, `current`, `max_current`, `battery_voltage` and `no_of_poles` are numbers; every other key is a string. `phase` is `single` or `three`; `amf` is `enable` or `disable`; `emission_norm` is `CPCB II` or `CPCB IV`. Dates are returned as recorded, typically YYYY-MM-DD.

**[Nexus note]** The PDF gives 14 ids and 14 names without pairing them explicitly; read in order they are 67 Car, 69 Chest Freezer, 73 Portable Compressor, 74 Tanker Truck, 76 E-Bike, 77 DC Energy Meter, 80 Vertical Freezer, 81 Storage, 82 Fuel Dispenser, 83 Chiller, 86 Flow Meter, 94 Process Analyzer, 119 Tractor, 129 Weather Monitoring Station (Car = 67 agrees with Nexus's fixture). Nexus's fleet (fixture of 2026-10-22) also has Tower Crane (135), Construction Equipment (133), Bus (132) and Truck (98), which are in neither list, so they fall under "Any other: `kva`, `capacity`".

### Status by category

`status` is offered for the categories whose live readings the API returns:

| category_id | Category | Values |
|---|---|---|
| 18 | DG Set | `running`, `stopped`, `disconnected`, `offline` |
| 71 | Fuel Tank | `connected`, `disconnected`, `offline` |
| 79 | AC Sub-Meter | `connected`, `disconnected`, `offline` |
| 93 | Solar Inverter | `connected`, `disconnected`, `offline` |
| Any other | — | null |

How it is worked out, each time you call:

- A reading is recent if it is no older than the asset's offline timeout (300 seconds unless set otherwise).
- No recent reading: `offline` if every device linked to the asset is offline; otherwise `disconnected`.
- Recent reading, DG Set: `running` if the reading reports the engine on; otherwise `stopped`.
- Recent reading, Fuel Tank, AC Sub-Meter or Solar Inverter: `connected`.

### Sample response

```json
{
  "success": true,
  "status": "success",
  "data": [
    {
      "id": "36390",
      "name": "Generator Set A",
      "lifecycle_status": "active",
      "category_id": 18,
      "category_name": "DG Set",
      "asset_info": { "make": "Cummins", "model": "C500", "...": "..." },
      "site_id": "4127",
      "site_name": "Pune WTP",
      "latitude": 18.5204,
      "longitude": 73.8567,
      "status": "running"
    },
    {
      "id": "36391",
      "name": "Incomer Meter",
      "lifecycle_status": "active",
      "category_id": 79,
      "category_name": "AC Sub-Meter",
      "asset_info": { "make": null, "model": null, "sl_no": null, "max_current": 63 },
      "site_id": null,
      "site_name": null,
      "latitude": null,
      "longitude": null,
      "status": "disconnected"
    }
  ],
  "pagination": { "total": 2, "page": 1, "limit": 20, "total_pages": 1 }
}
```

**[Nexus note]** The sample omits `created_at`, which the field table lists.

### Error Responses

| Status | Code | Cause |
|---|---|---|
| 400 | VALIDATION_ERROR | `page`, `limit` or `lifecycle_status` is out of range or not allowed |
| 401 | UNAUTHORIZED | Missing or invalid API key |
| 403 | FORBIDDEN | The path orgId isn't your key's organization, or the key lacks read access to assets |
| 429 | RATE_LIMIT_EXCEEDED | Too many requests; wait for Retry-After |
| 502 | BAD_GATEWAY | An internal service returned an error |
| 503 | SERVICE_UNAVAILABLE | Temporarily unavailable, or latest readings can't be read; retry after Retry-After or a short delay |

### Code Samples

cURL

```sh
curl 'https://api.datoms.io/v4/orgs/1000/assets?page=1&limit=20' \
    -H 'Authorization: Bearer <api key>'
```

cURL: active and deactivated assets

```sh
curl 'https://api.datoms.io/v4/orgs/1000/assets?lifecycle_status=all&limit=1000' \
    -H 'Authorization: Bearer <api key>'
```

Python (requests)

```python
import requests

resp = requests.get(
    "https://api.datoms.io/v4/orgs/1000/assets",
    params={"page": 1, "limit": 1000},
    headers={"Authorization": "Bearer <api key>"},
)
body = resp.json()
for asset in body["data"]:
    print(asset["id"], asset["name"], asset["category_name"])
```

---

## 2. Get Latest Telemetry Data for an Asset

Returns the most recent telemetry data point for one asset. Data is updated as each asset transmits, typically once a minute. Designed for occasional lookups and small dashboards; to poll a fleet, use Bulk Fetch Latest.

**[Nexus note]** Nexus calls this endpoint only from the CLI checks in `packages/datoms-client/scripts/` (ADR 0010, CLAUDE.md rule 5).

### Endpoint

```
GET /v4/orgs/{orgId}/assets/{assetId}/data/latest
```

Base URL (Production): `https://api.datoms.io`
Full request URL: `https://api.datoms.io/v4/orgs/{orgId}/assets/{assetId}/data/latest`

### Authentication

Every request must be authenticated with an API key issued by Datoms, passed as a Bearer token in the Authorization header. The key needs read access to assets.

| Header | Required | Description |
|---|---|---|
| Authorization | Yes | Bearer `<api key>` |

Network access: as above.

### Path Parameters

| Parameter | Type | Required | Description |
|---|---|---|---|
| orgId | string | Yes | Your organization ID (numeric). Must match your API key's organization |
| assetId | string | Yes | The asset's id from List Assets. Example: 36390 |

### Parameters returned

The `parameters` object holds the approved parameter set for the asset's category (its `category_id` from List Assets):

| Category | Parameters |
|---|---|
| DG Set (18) | 103 |
| Fuel Tank (71) | 4 |
| AC Sub-Meter (79) | 34 |
| Solar Inverter (93) | 23 |
| Any other category | none yet: `parameters` is an empty object |

Every key of the set is present. A missing or invalid reading is null. Decimal readings are numbers rounded to at most four decimal places; integer and status fields stay integers. Appendix A lists every key with its label and unit.

Timestamps: `data.time` is ISO 8601 UTC. The four fuel-event timestamps inside `parameters` (`fuel_filling_start_time`, `fuel_filling_end_time`, `fuel_drain_start_time`, `fuel_drain_end_time`) are integer Unix seconds. `calculated_idle_hour` is integer seconds.

### Rate Limiting

Per API key, per asset, three windows apply at once:

| Window | Limit | Headroom over polling once a minute |
|---|---|---|
| 5 minutes | 8 calls | 60% |
| 1 hour | 80 calls | 33% |
| 24 hours | 1,500 calls | 4% |

Limits apply to each asset separately. Rate-limit headers report the tightest window: `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset` (seconds until that window resets). On 429, `Retry-After` is the wait needed for every exhausted window.

### Response — 200 OK

| Field | Type | Description |
|---|---|---|
| success | boolean | Always true for a successful response |
| status | string | Always "success" |
| data.time | string (date-time) | Device-reported time of the reading, ISO 8601 UTC |
| data.parameters | object | The category's parameter set (see above and Appendix A) |

Sample response (DG Set, abridged)

```json
{
  "success": true,
  "status": "success",
  "data": {
    "time": "2026-10-20T06:54:38.000Z",
    "parameters": {
      "mc_st": 1,
      "hz": 50.02,
      "rpm": 1500,
      "volt": 415.2,
      "curr": 120.5,
      "watt": 86.4,
      "pf": 0.99,
      "fuel": 72.5,
      "temp": 78.4,
      "press": 3.1,
      "...": "other DG Set parameters"
    }
  }
}
```

### Error Responses

| Status | Code | Cause |
|---|---|---|
| 401 | UNAUTHORIZED | Missing or invalid API key |
| 403 | FORBIDDEN | The path orgId isn't your key's organization, or the key lacks read access to assets |
| 404 | NOT_FOUND | The asset doesn't exist, was deleted, or isn't in your organization |
| 404 | NO_DATA | The asset hasn't reported any data yet |
| 429 | RATE_LIMIT_EXCEEDED | Per-asset limit exceeded; wait for Retry-After |
| 503 | SERVICE_UNAVAILABLE | Temporarily unavailable; retry after a short delay |

### Code Samples

cURL

```sh
curl 'https://api.datoms.io/v4/orgs/1000/assets/36390/data/latest' \
    -H 'Authorization: Bearer <api key>'
```

Python (requests)

```python
import requests

resp = requests.get(
    "https://api.datoms.io/v4/orgs/1000/assets/36390/data/latest",
    headers={"Authorization": "Bearer <api key>"},
)
data = resp.json()["data"]
print(data["time"], data["parameters"].get("temp"))
```

---

## 3. Bulk Fetch Latest Asset Telemetry

Returns the latest telemetry for many assets in one request. The request body selects one of two modes:

- **Fleet mode** (`page`, `limit`, both optional): one row for every active asset you can access (the same assets List Assets returns by default), in fixed order, with a pagination object. An empty body or `{}` is fleet mode, page 1, default limit. Use `limit` 500 for full-fleet polling, and upsert each row by `asset_id`.
- **Id mode** (`asset_ids`, 1 to 500): one row per requested ID, in request order, with no pagination. Active and deactivated assets are both served.

The two modes can't be combined: `asset_ids` with `page` or `limit` returns 400. The 500-ID cap is the page, so 3,000 IDs take six requests.

Rows without data: an asset with no usable latest reading is returned as `{ "asset_id": "…", "success": false }`. In id mode this also covers IDs that aren't in your fleet, so don't infer ownership from this endpoint; refresh your ID list from List Assets on a schedule. Each successful row carries the parameter set for the asset's category (see Get Latest Telemetry and Appendix A). This is not an atomic fleet snapshot, and it doesn't return events produced between polls.

Compression: send `Accept-Encoding: gzip` to receive a compressed response when the body exceeds 1 KiB. Responses are private and not cacheable.

### Endpoint

```
POST /v4/orgs/{orgId}/assets/telemetry/latest/query
```

Base URL (Production): `https://api.datoms.io`
Full request URL: `https://api.datoms.io/v4/orgs/{orgId}/assets/telemetry/latest/query`

### Authentication

Every request must be authenticated with an API key issued by Datoms, passed as a Bearer token in the Authorization header. This endpoint must be enabled on your API key: it needs the `bulk_latest_telemetry_read` permission. A key without it receives 403 FORBIDDEN; contact Datoms to have it granted.

| Header | Required | Description |
|---|---|---|
| Authorization | Yes | Bearer `<api key>` |
| Content-Type | Yes | application/json |
| Accept-Encoding | No | gzip for a compressed response |

Network access: as above.

### Path Parameters

| Parameter | Type | Required | Description |
|---|---|---|---|
| orgId | string | Yes | Your organization ID (numeric). Must match your API key's organization |

### Request Body

| Field | Type | Mode | Description |
|---|---|---|---|
| page | integer | Fleet | Page number, starting at 1. Default 1. Keep the same limit throughout a scan |
| limit | integer | Fleet | Assets per page, 1 to 500. Default 100 |
| asset_ids | array | Id | 1 to 500 unique asset IDs. Each is a numeric ID (as a JSON number or string) or a UUID string. `7469` and `"7469"` count as duplicates. Any malformed ID rejects the whole request |

Unknown fields are rejected with 400.

### Rate Limiting

- Requests: 240 per minute per API key and organization.
- Organization-wide quota, counted in asset rows returned for assets in your fleet (with or without data), whatever the page size; IDs that aren't in your fleet aren't counted. Both modes draw on one pool:

| Window | Limit |
|---|---|
| 1 minute | 4F |
| 5 minutes | 8F |
| 1 hour | 100F |
| 24 hours (rolling) | 2,500F |

F is your fleet size: the number of assets your organization can access through the API (active and deactivated), rounded up to a multiple of 500, with a minimum of 500. For example, 70 assets gives F = 500, and 1,200 assets gives F = 1,500. There is no weekly or monthly rate limit.

Every response carries `X-RateLimit-Unit`, naming what the other rate-limit headers count: `asset-read-credits` when the response counted asset rows (the normal case), or `requests` when it counted nothing (for example an empty page).

### Response — 200 OK

| Field | Type | Description |
|---|---|---|
| success | boolean | Always true for a successful response |
| status | string | Always "success" |
| data | array | Fleet mode: the page. Id mode: one row per requested ID, in order |
| data[].asset_id | string | Asset ID. In id mode, your requested ID as a string |
| data[].success | boolean | true when the row carries telemetry; false when none is available (the row then has only `asset_id` and `success`) |
| data[].data.time | string (date-time) | Device-reported time of the reading, ISO 8601 UTC |
| data[].data.parameters | object | The asset category's parameter set |
| pagination | object | Fleet mode only: `total` (active assets), `page`, `limit`, `total_pages` |

Sample response (fleet mode, abridged)

```json
{
  "success": true,
  "status": "success",
  "data": [
    {
      "asset_id": "36390",
      "success": true,
      "data": {
        "time": "2026-10-20T06:54:38.000Z",
        "parameters": { "mc_st": 1, "hz": 50.02, "rpm": 1500, "fuel": 72.5, "...": "..." }
      }
    },
    { "asset_id": "36391", "success": false }
  ],
  "pagination": { "total": 47, "page": 1, "limit": 500, "total_pages": 1 }
}
```

### Error Responses

| Status | Code | Cause |
|---|---|---|
| 400 | VALIDATION_ERROR | Modes combined; empty, oversized, duplicate or malformed `asset_ids`; `page` or `limit` out of range; unknown field; body isn't JSON |
| 401 | UNAUTHORIZED | Missing or invalid API key |
| 403 | FORBIDDEN | The path orgId isn't your key's organization, or the key lacks `bulk_latest_telemetry_read` |
| 422 | PAGE_RESPONSE_TOO_LARGE | The page is too large to return; see below |
| 429 | RATE_LIMIT_EXCEEDED | The request limit or the quota was exceeded; wait for Retry-After |
| 502 | BAD_GATEWAY | An internal service returned an unexpected error |
| 503 | SERVICE_UNAVAILABLE | Temporarily unavailable; retry after a short delay |
| 504 | GATEWAY_TIMEOUT | An internal call timed out |

### Handling 422 (PAGE_RESPONSE_TOO_LARGE)

Don't retry the same request unchanged. In fleet mode, halve the limit and resume from the same point; in id mode, split the ID list into two requests. A 422 doesn't count against your quota.

```
new_limit = max(1, floor(old_limit / 2))
resume_page = floor(((old_page - 1) * old_limit) / new_limit) + 1
```

### Code Samples

cURL: fleet mode

```sh
curl --compressed -X POST \
    'https://api.datoms.io/v4/orgs/1000/assets/telemetry/latest/query' \
    -H 'Authorization: Bearer <api key>' \
    -H 'Content-Type: application/json' \
    -d '{ "page": 1, "limit": 500 }'
```

cURL: id mode

```sh
curl --compressed -X POST \
    'https://api.datoms.io/v4/orgs/1000/assets/telemetry/latest/query' \
    -H 'Authorization: Bearer <api key>' \
    -H 'Content-Type: application/json' \
    -d '{ "asset_ids": ["36390", "36391"] }'
```

Node.js: fleet-mode page loop

```js
for (let page = 1; ; page += 1) {
  const response = await fetch(
    'https://api.datoms.io/v4/orgs/1000/assets/telemetry/latest/query',
    {
      method: 'POST',
      headers: {
        Authorization: 'Bearer <api key>',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ page, limit: 500 }),
    }
  );
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const body = await response.json();
  for (const row of body.data) await upsertByAssetId(row);
  if (page >= body.pagination.total_pages) break;
}
```

---

## 4. List Sites

Returns your organization's sites, page by page, newest first. Each site's `id` is the value List Assets returns in `site_id`, so you can group assets by site. Deleted sites are never listed. If your organization is set up as a customer group, the list also includes its active direct member organizations' sites, as List Assets does.

### Endpoint

```
GET /v4/orgs/{orgId}/sites
```

Base URL (Production): `https://api.datoms.io`
Full request URL: `https://api.datoms.io/v4/orgs/{orgId}/sites?page=1&limit=100`

### Authentication

Every request must be authenticated with an API key issued by Datoms, passed as a Bearer token in the Authorization header. The key needs the sites read permission; a key without it receives 403 FORBIDDEN.

| Header | Required | Description |
|---|---|---|
| Authorization | Yes | Bearer `<api key>` |

Network access: as above.

### Path Parameters

| Parameter | Type | Required | Description |
|---|---|---|---|
| orgId | string | Yes | Your organization ID (numeric). Must match your API key's organization |

### Query Parameters

| Parameter | Type | Default | Description |
|---|---|---|---|
| page | integer | 1 | Page number, starting at 1 |
| limit | integer | 20 | Items per page, 1 to 1,000 |

Unknown query parameters are ignored.

### Rate Limiting

60 requests per minute per API key and organization. Rate-limit headers returned: `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`; `Retry-After` on 429.

### Response — 200 OK

| Field | Type | Description |
|---|---|---|
| success | boolean | Always true for a successful response |
| status | string | Always "success" |
| data[].id | string | Site ID: the numeric Datoms ID as a string, or a UUID for a site created without one. Matches `site_id` in List Assets |
| data[].name | string | Site name |
| data[].category_id | integer or null | Site type |
| data[].category_name | string or null | Site type name |
| data[].latitude | number or null | Latitude, −90 to 90 (WGS 84). null when not recorded; placeholder positions such as (0, 0) and (−1, −1) are never returned. `latitude` and `longitude` are both set or both null |
| data[].longitude | number or null | Longitude, −180 to 180 (WGS 84). null when not recorded; never 0 |
| pagination | object | `total`, `page`, `limit`, `total_pages` |

Sample response

```json
{
  "success": true,
  "status": "success",
  "data": [
    { "id": "4127", "name": "Pune WTP", "category_id": 12, "category_name": "Water Treatment Plant", "latitude": 18.5204, "longitude": 73.8567 },
    { "id": "4130", "name": "Chakan Plant", "category_id": 7, "category_name": "Manufacturing Plant", "latitude": null, "longitude": null }
  ],
  "pagination": { "total": 2, "page": 1, "limit": 100, "total_pages": 1 }
}
```

### Error Responses

| Status | Code | Cause |
|---|---|---|
| 400 | VALIDATION_ERROR | `page` or `limit` is out of range |
| 401 | UNAUTHORIZED | Missing or invalid API key |
| 403 | FORBIDDEN | The path orgId isn't your key's organization, or the key lacks the sites read permission |
| 429 | RATE_LIMIT_EXCEEDED | Too many requests; wait for Retry-After |
| 502 | BAD_GATEWAY | An internal service returned an error |
| 503 | SERVICE_UNAVAILABLE | Temporarily unavailable; retry after a short delay |

### Code Samples

cURL

```sh
curl 'https://api.datoms.io/v4/orgs/1000/sites?page=1&limit=1000' \
    -H 'Authorization: Bearer <api key>'
```

---

## 5. Customer Events

Returns the events raised for your assets and sites: faults, threshold violations, maintenance, and activities such as a DG turning on or off, or an asset going offline and coming back online. These are the events behind the notifications on the Datoms platform; faults reported by the equipment arrive as fault events.

An event is a point-in-time record that an alert rule raised on an asset or a site. It never changes after it is recorded. A condition that starts and later clears produces two events: `trigger_type` is `violation` when it started and `revocation` when it cleared.

The list endpoints are for browsing and reports. They are not designed for keeping a complete copy of every event; a feed for that purpose is coming.

### Endpoint

```
GET /v4/orgs/{orgId}/events
GET /v4/orgs/{orgId}/assets/{assetId}/events
GET /v4/orgs/{orgId}/sites/{siteId}/events
GET /v4/orgs/{orgId}/events/{eventId}
```

- `/events`: your events in a time window, newest first.
- `/assets/{assetId}/events`: one asset's events.
- `/sites/{siteId}/events`: a site's own events, and the events of assets that were at that site when the event happened.
- `/events/{eventId}`: one event.

Base URL (Production): `https://api.datoms.io`
Full request URL: `https://api.datoms.io/v4/orgs/{orgId}/events?category=fault&limit=100`

### Authentication

Every request must be authenticated with an API key issued by Datoms, passed as a Bearer token in the Authorization header. These endpoints need the events read permission (`events_read`) on your API key. A key without it receives 403 FORBIDDEN; contact Datoms to have it granted.

| Header | Required | Description |
|---|---|---|
| Authorization | Yes | Bearer `<api key>` |

Network access: as above.

**Which events you see:** the events of assets and sites currently owned by your organization, active or deactivated, and, if your organization is set up as a customer group, by its active direct member organizations. When an asset is reassigned to another customer, neither organization sees its earlier events. Events are kept for 365 days after they are recorded.

### Path Parameters

| Parameter | Type | Required | Description |
|---|---|---|---|
| orgId | string | Yes | Your organization ID (numeric). Must match your API key's organization |
| assetId | string | Asset path | The asset's id from List Assets: digits, or a UUID |
| siteId | string | Site path | The site's id from List Sites: digits |
| eventId | string | Single-event path | The event's id: 1 to 64 characters of letters, digits, `_` and `-` |

A malformed ID returns 400. An asset, site or event that doesn't exist, isn't visible to you or has expired returns 404.

### Query Parameters

For the three list endpoints. The single-event endpoint takes none.

| Parameter | Type | Default | Description |
|---|---|---|---|
| from | date-time | Start of today, in your organization's timezone | Inclusive, on `generated_at`. Must include a timezone (Z or ±hh:mm). Must not be after `to`, more than 31 days before `to`, or more than 365 days ago |
| to | date-time | Now | Inclusive, on `generated_at`. A time later than now is treated as now |
| category | string | All categories | Comma-separated: `activity`, `fault`, `maintenance`, `violation` |
| page | integer | 1 | Page number, starting at 1 |
| limit | integer | 20 | Events per page, 1 to 1,000 (larger values are treated as 1,000) |

- With no `from` and `to`, a call returns today's events so far. "Today" uses your organization's timezone setting (India time if none is set).
- One call covers at most 31 days, within the last 365 days. Use windows of 7 days or less: a first request covering 31 days can take long enough to time out (504).
- Events are ordered newest first by `generated_at`, then by `id`.
- `pagination.total` counts matching events up to 100,000; beyond that it stays at 100,000 and `total_capped` is true. Pages must start within the first 100,000 events, so narrow the window to read more.
- Unknown query parameters are ignored. A known parameter given more than once returns 400.

### Rate Limiting

One quota per API key and organization, shared by all the events endpoints:

| Window | Limit |
|---|---|
| 5 minutes | 30 calls |
| 1 hour | 300 calls |
| 24 hours | 4,000 calls |

At most 2 events requests can run at once per API key; a third receives 429. Responses carry `X-RateLimit-Limit`, `X-RateLimit-Remaining` and `X-RateLimit-Reset` (seconds until the tightest window admits another call). On 429, `Retry-After` gives the seconds to wait.

### Response — 200 OK

Lists return the events on the requested page:

| Field | Type | Description |
|---|---|---|
| success | boolean | Always true for a successful response |
| status | string | Always "success" |
| data | array | Event objects (see below), newest first |
| pagination.page | integer | Current page |
| pagination.limit | integer | Page size used |
| pagination.total | integer | Matching events, up to 100,000 |
| pagination.total_pages | integer | Number of pages |
| pagination.total_capped | boolean | true when more than 100,000 events match |
| window.from | string | The start of the window actually used, after defaults |
| window.to | string | The end of the window actually used |

One event returns `success`, `status` and `data`, a single event object.

#### Event object

Every key is always present; null means the field doesn't apply. Times are ISO 8601 UTC with milliseconds.

| Field | Type | Description |
|---|---|---|
| id | string | Unique event ID. Store it as text |
| category | string | `activity`, `fault`, `maintenance` or `violation`. More values may be added; accept values you don't recognise |
| trigger_type | string | `violation` when the rule's condition started, `revocation` when it cleared. More values may be added |
| entity_type | string | `asset` or `site`: what the event is about |
| entity_id | string | The asset's ID (as in List Assets) or the site's ID (as in List Sites) |
| generated_at | string | When the event happened, from the reading that triggered it. The lists filter and sort on it |
| recorded_at | string | When Datoms recorded the event. It can be later than `generated_at` when data arrives late |
| rule_template_name | string or null | Name of the rule template that raised the event; null if the rule has no template |
| message | string | The event's text, as shown on the platform; "" if none was recorded |
| rule_params | array | The parameter the rule watched (see below). `[]` when the rule names no parameter, as for faults, DG on/off and offline/online events today |

#### `rule_params` elements

| Field | Type | Description |
|---|---|---|
| param | string | Parameter key |
| value | number, string, boolean or null | The value when the rule fired; null if not recorded |
| operator | string or null | `gt`, `lt` or `eq`: how the recorded value compares with threshold. null unless both are known |
| threshold | number, string, boolean or null | The limit the value crossed; null if the rule stores no limit |
| unit | string or null | Unit of value and threshold, for example kW, °C or %; null if none |

Always loop over `rule_params`; don't read only its first element.

Sample response

```json
{
  "success": true,
  "status": "success",
  "data": [
    {
      "id": "8412093",
      "category": "violation",
      "trigger_type": "violation",
      "entity_type": "asset",
      "entity_id": "13727",
      "generated_at": "2026-10-18T11:53:20.000Z",
      "recorded_at": "2026-10-18T11:53:24.000Z",
      "rule_template_name": "Temperature Greater Than Threshold L1",
      "message": "Chamber 1 Temperature Greater Than Threshold L1 for more than 5 Minutes",
      "rule_params": [
        { "param": "temp", "value": 4.8, "operator": "gt", "threshold": 4, "unit": "°C" }
      ]
    },
    {
      "id": "8412236",
      "category": "activity",
      "trigger_type": "revocation",
      "entity_type": "asset",
      "entity_id": "20131",
      "generated_at": "2026-10-18T11:05:30.000Z",
      "recorded_at": "2026-10-18T11:05:31.000Z",
      "rule_template_name": "Asset Connected",
      "message": "Exhaust Fan 1 is connected",
      "rule_params": []
    }
  ],
  "pagination": { "page": 1, "limit": 20, "total": 2, "total_pages": 1, "total_capped": false },
  "window": { "from": "2026-10-17T20:00:00.000Z", "to": "2026-10-18T12:00:00.000Z" }
}
```

### Error Responses

| Status | Code | Cause |
|---|---|---|
| 400 | VALIDATION_ERROR | Malformed asset, site or event ID; invalid `from` or `to`, or `from` after `to`; a window over 31 days or starting more than 365 days ago; invalid category; `page` or `limit` below 1; a page starting beyond the first 100,000 events; a parameter given more than once |
| 401 | UNAUTHORIZED | Missing or invalid API key |
| 403 | FORBIDDEN | The path orgId isn't your key's organization, or the key lacks the events read permission |
| 404 | NOT_FOUND | The asset, site or event doesn't exist, isn't visible to you, or has expired |
| 429 | RATE_LIMIT_EXCEEDED | Over the quota, or more than 2 requests running at once; wait for Retry-After |
| 502 | BAD_GATEWAY | An internal service returned an unexpected error |
| 503 | SERVICE_UNAVAILABLE | Temporarily unavailable; retry after a short delay |
| 504 | GATEWAY_TIMEOUT | The query took too long; use a shorter window (7 days or less), or retry later |

### Code Samples

cURL: today's events

```sh
curl 'https://api.datoms.io/v4/orgs/1000/events' \
    -H 'Authorization: Bearer <api key>'
```

cURL: one asset's faults over 7 days

```sh
curl 'https://api.datoms.io/v4/orgs/1000/assets/13727/events?from=2026-10-14T00:00:00Z&to=2026-10-21T00:00:00Z&category=fault&limit=100' \
    -H 'Authorization: Bearer <api key>'
```

cURL: one event

```sh
curl 'https://api.datoms.io/v4/orgs/1000/events/8412093' \
    -H 'Authorization: Bearer <api key>'
```

---

## Appendix A: Parameter Reference

The parameters returned by Get Latest Telemetry and Bulk Fetch Latest, by asset category. Every key is present in every response for that category; a missing or invalid reading is null.

**[Nexus note]** The `#` column is the row order in the PDF and is not part of the source. An empty Unit cell means the PDF gives no unit. For the four fuel-event `*_time` keys and `calculated_idle_hour`, the PDF prints the explanatory note inside the Label column; it is copied as printed. The keys, labels and units match `docs/source/datoms-parameters.md` (12 Oct 2026) except where `docs/scope/datoms-api-2026-10-21-gap.md` section 9 says otherwise.

### DG Set (category 18) (103 parameters)

| # | Key | Label | Unit | Type |
|---|---|---|---|---|
| 1 | `mc_st` | Machine Status |  | integer |
| 2 | `hz` | Generator Avg Frequency | Hz | number |
| 3 | `vbat` | Battery Voltage | V | number |
| 4 | `rpm` | Engine Speed | RPM | number |
| 5 | `curr` | Load Avg Current | A | number |
| 6 | `watt` | Generator Total Active Power | kW | number |
| 7 | `rnhr` | Run Hour | Hr | number |
| 8 | `volt` | Generator Avg L-N Voltage | V | number |
| 9 | `pf` | Generator Avg Power Factor |  | number |
| 10 | `fuel` | Fuel Level | % | number |
| 11 | `temp` | Coolant Temperature | °C | number |
| 12 | `press` | Lube Oil Pressure | Bar | number |
| 13 | `fuel_consumption` | Fuel Consumption | L | number |
| 14 | `fuel_filled` | Fuel Filled | L | number |
| 15 | `fuel_theft` | Fuel Drained | L | number |
| 16 | `enrg` | Generator Active Energy | kWh | number |
| 17 | `apow` | Generator Total Apparent Power | kVA | number |
| 18 | `rpow` | Generator Total Reactive Power | kVAR | number |
| 19 | `rm_temp` | Room Temperature | °C | number |
| 20 | `cur_ir` | Load L1 Current | A | number |
| 21 | `cur_iy` | Load L2 Current | A | number |
| 22 | `cur_ib` | Load L3 Current | A | number |
| 23 | `mpow_r` | Mains L1 Active Power | kW | number |
| 24 | `mpow_y` | Mains L2 Active Power | kW | number |
| 25 | `mpow_b` | Mains L3 Active Power | kW | number |
| 26 | `mapow_r` | Mains L1 Apparent Power | kVA | number |
| 27 | `mapow_y` | Mains L2 Apparent Power | kVA | number |
| 28 | `mapow_b` | Mains L3 Apparent Power | kVA | number |
| 29 | `mrpow_r` | Mains L1 Reactive Power | kVAR | number |
| 30 | `mrpow_y` | Mains L2 Reactive Power | kVAR | number |
| 31 | `mrpow_b` | Mains L3 Reactive Power | kVAR | number |
| 32 | `mt_pf` | Mains Avg Power Factor |  | number |
| 33 | `mt_power` | Mains Total Active Power | kW | number |
| 34 | `mr_power` | Mains Total Reactive Power | kVAR | number |
| 35 | `ma_power` | Mains Total Apparent Power | kVA | number |
| 36 | `ma_energy` | Mains Apparent Energy | kVAh | number |
| 37 | `mr_energy` | Mains Reactive Energy | kVARh | number |
| 38 | `mt_energy` | Mains Active Energy | kWh | number |
| 39 | `mrun_hr` | Mains Runhour | Hr | number |
| 40 | `gpow_r` | Generator L1 Active Power | kW | number |
| 41 | `gpow_y` | Generator L2 Active Power | kW | number |
| 42 | `gpow_b` | Generator L3 Active Power | kW | number |
| 43 | `gapow_r` | Generator L1 Apparent Power | kVA | number |
| 44 | `gapow_y` | Generator L2 Apparent Power | kVA | number |
| 45 | `gapow_b` | Generator L3 Apparent Power | kVA | number |
| 46 | `grpow_r` | Generator L1 Reactive Power | kVAR | number |
| 47 | `grpow_y` | Generator L2 Reactive Power | kVAR | number |
| 48 | `grpow_b` | Generator L3 Reactive Power | kVAR | number |
| 49 | `ga_energy` | Generator Apparent Energy | kVAh | number |
| 50 | `gr_energy` | Generator Reactive Energy | kVARh | number |
| 51 | `ser_due_hr` | Service Hour Due | Hr | number |
| 52 | `mvol` | Mains Avg L-N Voltage | V | number |
| 53 | `bts_vbat1` | BTS Battery Voltage 1 | V | number |
| 54 | `bts_vbat2` | BTS Battery Voltage 2 | V | number |
| 55 | `calculated_energy` | Energy Generation | kWh | number |
| 56 | `load_percentage` | Load Percentage | % | number |
| 57 | `dg_lock_status` | DG Lock Status |  | integer |
| 58 | `lat` | Latitude |  | number |
| 59 | `long` | Longitude |  | number |
| 60 | `mcur_ir` | Mains Current Phase1 (R) | A | number |
| 61 | `mcur_iy` | Mains Current Phase2 (Y) | A | number |
| 62 | `mcur_ib` | Mains Current Phase3 (B) | A | number |
| 63 | `mcurr` | Mains Current Total | A | number |
| 64 | `is_moving` | Movement Status |  | integer |
| 65 | `fuel_consume` | Fuel Consumed | L | number |
| 66 | `fuel_press` | Fuel Pressure | psi | number |
| 67 | `fuel_rate` | Fuel Rate | L/h | number |
| 68 | `fuel_consumption_rate` | Lifetime Fuel Consumption Rate | L/h | number |
| 69 | `amb_temp` | Ambient Air Temperature | °C | number |
| 70 | `def_con` | DEF Concentration | % | number |
| 71 | `no_of_trips` | No of trips |  | integer |
| 72 | `gt_under_fault` | Genset in fault |  | integer |
| 73 | `gt_availability` | Gen available |  | integer |
| 74 | `com_shtdn_st` | Common shut down |  | integer |
| 75 | `com_elec_trip_st` | Common electric trip |  | integer |
| 76 | `com_warn_st` | Common warning |  | integer |
| 77 | `com_notificatn_st` | Common notification |  | integer |
| 78 | `under_maintenance` | Maintenance |  | integer |
| 79 | `fuel_filling_start_value` | Fuel Filling Start Value | % | number |
| 80 | `fuel_filling_end_value` | Fuel Filling End Value | % | number |
| 81 | `fuel_filling_start_time` | Fuel Filling Start Time. Whole Unix seconds; millisecond inputs are converted. Zero is preserved |  | integer |
| 82 | `fuel_filling_end_time` | Fuel Filling End Time. Whole Unix seconds; millisecond inputs are converted. Zero is preserved |  | integer |
| 83 | `fuel_drain_start_value` | Fuel Drain Start Value | % | number |
| 84 | `fuel_drain_end_value` | Fuel Drain End Value | % | number |
| 85 | `fuel_drain_start_time` | Fuel Drain Start Time. Whole Unix seconds; millisecond inputs are converted. Zero is preserved |  | integer |
| 86 | `fuel_drain_end_time` | Fuel Drain End Time. Whole Unix seconds; millisecond inputs are converted. Zero is preserved |  | integer |
| 87 | `def_aft_t1` | DEF Tank Level | % | number |
| 88 | `oil_flt_dp` | Oil Filter Differential Pressure | Bar | number |
| 89 | `fuel_flt_dp` | Fuel Filter Differential Pressure | Bar | number |
| 90 | `air_flt_dp` | Air Filter Differential Pressure | Bar | number |
| 91 | `eng_oil_lvl` | Engine Oil Level | % | number |
| 92 | `cool_lvl` | Coolant Level | % | number |
| 93 | `no_of_estops` | Number of Emergency Stops |  | integer |
| 94 | `fuel_consumption_perc` | Fuel Consumption Percentage | % | number |
| 95 | `fuel_filled_perc` | Fuel Filled Percentage | % | number |
| 96 | `fuel_theft_perc` | Fuel Drained Percentage | % | number |
| 97 | `calculated_energy_p_fuel_consumption` | Fuel Efficiency | kWh/L | number |
| 98 | `offline_trip_consumption` | Offline Trip Fuel Consumption | L | number |
| 99 | `fuel_filling_start_value_lt` | Fuel Filling Start Value Litres | L | number |
| 100 | `fuel_filling_end_value_lt` | Fuel Filling End Value Litres | L | number |
| 101 | `fuel_drain_start_value_lt` | Fuel Drain Start Value Litres | L | number |
| 102 | `fuel_drain_end_value_lt` | Fuel Drain End Value Litres | L | number |
| 103 | `calculated_idle_hour` | Idle Run Hour (sec). Integer seconds; no hours conversion |  | integer |

### Fuel Tank (category 71) (4 parameters)

| # | Key | Label | Unit | Type |
|---|---|---|---|---|
| 1 | `fuel` | Fuel Level | % | number |
| 2 | `fuel_litre` | Fuel (Litre) | L | number |
| 3 | `fuel_consumption` | Fuel Consumption (Dispensed) | L | number |
| 4 | `fuel_filled` | Fuel Filled | L | number |

### AC Sub-Meter (category 79) (34 parameters)

| # | Key | Label | Unit | Type |
|---|---|---|---|---|
| 1 | `mrun_hr` | Mains Runhour | Hr | number |
| 2 | `mt_energy` | Active Energy | kWh | number |
| 3 | `mt_power` | Total Active Power | kW | number |
| 4 | `mvol` | Avg L-N Voltage | V | number |
| 5 | `mcurr` | Average Phase Current | A | number |
| 6 | `tot_curr` | Total Phase Current | A | number |
| 7 | `mvol_r` | L1-N Voltage | V | number |
| 8 | `mvol_y` | L2-N Voltage | V | number |
| 9 | `mvol_b` | L3-N Voltage | V | number |
| 10 | `mvol_ry` | L1-L2 Voltage | V | number |
| 11 | `mvol_yb` | L2-L3 Voltage | V | number |
| 12 | `mvol_br` | L3-L1 Voltage | V | number |
| 13 | `mvolt_p` | Avg L-L Voltage | V | number |
| 14 | `mcur_ir` | Phase Current L1 | A | number |
| 15 | `mcur_iy` | Phase Current L2 | A | number |
| 16 | `mcur_ib` | Phase Current L3 | A | number |
| 17 | `mpow_r` | L1 Active Power | kW | number |
| 18 | `mpow_y` | L2 Active Power | kW | number |
| 19 | `mpow_b` | L3 Active Power | kW | number |
| 20 | `mr_power` | Total Reactive Power | kVAR | number |
| 21 | `mrpow_r` | L1 Reactive Power | kVAR | number |
| 22 | `mrpow_y` | L2 Reactive Power | kVAR | number |
| 23 | `mrpow_b` | L3 Reactive Power | kVAR | number |
| 24 | `ma_power` | Total Apparent Power | kVA | number |
| 25 | `mapow_r` | L1 Apparent Power | kVA | number |
| 26 | `mapow_y` | L2 Apparent Power | kVA | number |
| 27 | `mapow_b` | L3 Apparent Power | kVA | number |
| 28 | `mt_pf` | Avg Power Factor |  | number |
| 29 | `mpf_r` | L1 Power Factor |  | number |
| 30 | `mpf_y` | L2 Power Factor |  | number |
| 31 | `mpf_b` | L3 Power Factor |  | number |
| 32 | `mfreq` | Avg Frequency | Hz | number |
| 33 | `ma_energy` | Apparent Energy | kVAh | number |
| 34 | `mr_energy` | Reactive Energy | kVARh | number |

### Solar Inverter (category 93) (23 parameters)

| # | Key | Label | Unit | Type |
|---|---|---|---|---|
| 1 | `mpow_r` | AC L1 Active Power | kW | number |
| 2 | `mpow_y` | AC L2 Active Power | kW | number |
| 3 | `mpow_b` | AC L3 Active Power | kW | number |
| 4 | `ma_energy` | AC Apparent Energy | kVAh | number |
| 5 | `mcurr` | AC Average Phase Current | A | number |
| 6 | `mt_pf` | AC Average Power Factor |  | number |
| 7 | `mvol_ry` | AC L1-L2 Voltage | V | number |
| 8 | `mvol_r` | AC L1-N Voltage | V | number |
| 9 | `mvol_yb` | AC L2-L3 Voltage | V | number |
| 10 | `mvol_y` | AC L2-N Voltage | V | number |
| 11 | `mvol_br` | AC L3-L1 Voltage | V | number |
| 12 | `mvol_b` | AC L3-N Voltage | V | number |
| 13 | `mcur_ir` | AC Phase Current L1 | A | number |
| 14 | `mcur_iy` | AC Phase Current L2 | A | number |
| 15 | `mcur_ib` | AC Phase Current L3 | A | number |
| 16 | `mr_energy` | AC Reactive Energy | kVArh | number |
| 17 | `ma_power` | AC Total Apparent Power | kVA | number |
| 18 | `mr_power` | AC Total Reactive Power | kVAr | number |
| 19 | `freq` | Inverter Frequency | Hz | number |
| 20 | `mvol` | Phase Voltage | V | number |
| 21 | `calculated_sol_enrg` | Solar Energy | kWh | number |
| 22 | `sol_enrg` | Solar Generation | kWh | number |
| 23 | `inv_power` | Inverter Total Power | kW | number |
