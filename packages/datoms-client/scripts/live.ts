// Live DATOMS CLI. Refuses to run unless DATOMS_LIVE=true (set on the command line only, never
// in a file). This is the ONLY place `GET /assets/{id}/data/latest` is called (ADR 0010).
//
//   DATOMS_LIVE=true pnpm --filter @nexus/datoms-client live -- --env-file <path-to-.env> <command>
//
// Commands:
//   list                 GET /assets, at most 5 pages (limit 60 per minute per API key and organisation)
//   latest <id>...       exactly ONE data/latest call per id (per key and asset: 8 per 5 min, 80 per h, 1,500 per 24 h)
//   bulk <id>...         exactly ONE bulk call, id mode, 1 to 10 ids; add --fleet for fleet mode
//                        (page 1, limit 500; spends credits, use sparingly)
//   events --hours N     GET /events for the last N hours (1 to 24), at most 2 pages, then stop (ADR 0015).
//                        Prints the shape only (counts, keys, rate-limit headers), never message text. Add
//                        --record to save the pages, redacted, as fixtures/events-list-recorded-page<n>.json.
//   sites                GET /sites (List Sites, D21-06), at most 2 pages of 1,000, then stop (60 per minute per
//                        API key and organisation, shared with the worker). Prints the shape only (counts, field
//                        names, how many have a type and a position, rate-limit headers), never names or positions.
//                        Add --record to save the pages, redacted, as fixtures/sites-list-recorded-page<n>.json.
//   event <id>           exactly ONE single-event call (CLI only)
//   asset-events <id> --hours N   exactly ONE call for one asset's events (CLI only)
//   site-events <id> --hours N    exactly ONE call for one site's events (CLI only)
//                        The events quota (30 per 5 min, 300 per hour, 4,000 per 24 h) is shared with the worker.
//
// `pnpm live` compiles src/ and scripts/ first (tsc, no new dependency), then runs this file.
import {
  DatomsClient,
  assertLive,
  assetListQuery,
  eventRows,
  eventsListQuery,
  loadDatomsConfig,
  mapEventsPage,
  mapSitesPage,
  siteRows,
  sitesListQuery,
  SITES_PAGE_LIMIT,
  type DatomsResponse,
  type RawEventsList,
  type RawSitesList,
} from '../src/index.js';
import { DatomsHttp } from '../src/http.js';
import {
  MAX_BULK_IDS,
  MAX_EVENTS_PAGES,
  MAX_LATEST_IDS,
  MAX_SITES_PAGES,
  assetEventsPath,
  eventPath,
  eventsWindowOfHours,
  latestPath,
  loadEnvFileKeepingLiveGate,
  parseEventsHours,
  siteEventsPath,
  validateIds,
} from './guards.js';
import { FIXTURES_DIR, fixturePath, saveFixture } from './record.js';
import { cadence, median, nullStats, type RawRow } from './fleet-analysis.js';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const argv = process.argv.slice(2);
const envIdx = argv.indexOf('--env-file');
if (envIdx >= 0) {
  const path = argv[envIdx + 1];
  if (!path) throw new Error('--env-file needs a path');
  loadEnvFileKeepingLiveGate(path); // nothing is printed; the file cannot turn DATOMS_LIVE on
  argv.splice(envIdx, 2);
}
const fleet = argv.includes('--fleet');
const record = argv.includes('--record');
const hoursIdx = argv.indexOf('--hours');
const rest = argv.filter(
  (a, i) =>
    a !== '--fleet' &&
    a !== '--record' &&
    a !== '--' &&
    !(hoursIdx >= 0 && (i === hoursIdx || i === hoursIdx + 1)),
);
const [cmd, ...args] = rest;
const config = loadDatomsConfig();
assertLive(config);
const client = new DatomsClient(config);
const http = new DatomsHttp(config, undefined, undefined, {
  allowPerAssetLatest: true,
  allowCliOnlyEvents: true,
});

/**
 * The shape of an events body: counts, field names and the distinct categories, trigger and entity types. Never the
 * message, rule name or values (untrusted text that may name a place; Q87).
 */
function showEvents(body: RawEventsList | undefined): void {
  const rows = eventRows(body);
  const mapped = mapEventsPage(body, Date.now());
  const keys = new Map<string, number>();
  const count = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);
  const categories = new Map<string, number>();
  const triggers = new Map<string, number>();
  const entities = new Map<string, number>();
  const paramKeys = new Map<string, number>();
  for (const r of rows) {
    if (r && typeof r === 'object') for (const k of Object.keys(r)) count(keys, k);
  }
  for (const e of mapped.events) {
    count(categories, e.category ?? '(absent)');
    count(triggers, e.triggerType ?? '(absent)');
    count(entities, e.entityType ?? '(absent)');
    for (const p of e.ruleParams) count(paramKeys, p.param);
  }
  console.log(
    `  rows=${rows.length} mapped=${mapped.events.length} invalid=${mapped.invalid} paramsDropped=${mapped.paramsDropped} totalCapped=${String(mapped.totalCapped)}`,
  );
  console.log('  pagination', JSON.stringify(mapped.pagination ?? null));
  console.log('  window', JSON.stringify(mapped.window ?? null));
  console.log('  event fields', JSON.stringify([...keys.entries()]));
  console.log('  categories', JSON.stringify([...categories.entries()]));
  console.log('  trigger types', JSON.stringify([...triggers.entries()]));
  console.log('  entity types', JSON.stringify([...entities.entries()]));
  console.log('  rule_params keys', JSON.stringify([...paramKeys.entries()]));
}

/**
 * The shape of a List Sites body: counts, field names, how many sites have a type and a position. Never a name, type
 * name, id or position (Q79 (3): site positions are treated like project positions).
 */
function showSites(body: RawSitesList | undefined): void {
  const rows = siteRows(body);
  const mapped = mapSitesPage(body);
  const keys = new Map<string, number>();
  for (const r of rows) {
    if (r && typeof r === 'object') for (const k of Object.keys(r)) keys.set(k, (keys.get(k) ?? 0) + 1);
  }
  const withType = mapped.sites.filter((s) => s.siteTypeId !== undefined || s.siteTypeName !== undefined);
  const withPosition = mapped.sites.filter((s) => s.latitude !== undefined);
  console.log(
    `  rows=${rows.length} mapped=${mapped.sites.length} invalid=${mapped.invalidRows} withType=${withType.length} withPosition=${withPosition.length}`,
  );
  console.log('  pagination', JSON.stringify(mapped.pagination ?? null));
  console.log('  site fields', JSON.stringify([...keys.entries()]));
}

interface LatestBody {
  data: { time: string; parameters: Record<string, unknown> };
}

function show(label: string, res: DatomsResponse): void {
  // Status, error code and rate-limit response headers only. Never request headers.
  console.log(
    `${label}: HTTP ${res.status} ${res.durationMs} ms`,
    res.error?.code ? `error=${res.error.code}` : '',
    JSON.stringify(res.rateLimit),
  );
}

if (cmd === 'list') {
  // At most 5 requests in total (limit: 60 per minute per API key and organisation).
  let page = 1;
  let totalPages = 1;
  const all: Record<string, unknown>[] = [];
  while (page <= totalPages && page <= 5) {
    const res = await client.listAssets(page, 1000);
    show(`GET /assets page ${page}`, res);
    saveFixture(
      `assets-list-page${page}.json`,
      'GET',
      assetListQuery(page, 1000),
      res,
      config.token,
    );
    if (!res.ok || !res.body) break;
    totalPages = res.body.pagination.total_pages;
    console.log('pagination', JSON.stringify(res.body.pagination));
    all.push(...res.body.data);
    page++;
  }
  console.log('assets received', all.length);
  const keys = new Map<string, number>();
  for (const a of all) for (const k of Object.keys(a)) keys.set(k, (keys.get(k) ?? 0) + 1);
  console.log('asset fields', JSON.stringify([...keys.entries()]));
  // Low-cardinality string fields (candidates for the category), and nested objects one level down.
  const flat = (a: Record<string, unknown>): Record<string, unknown> => {
    const o: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(a)) {
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        for (const [k2, v2] of Object.entries(v as Record<string, unknown>)) o[`${k}.${k2}`] = v2;
      } else o[k] = v;
    }
    return o;
  };
  const dist = new Map<string, Map<string, number>>();
  for (const a of all) {
    for (const [k, v] of Object.entries(flat(a))) {
      if (typeof v !== 'string') continue;
      const m = dist.get(k) ?? new Map<string, number>();
      m.set(v, (m.get(v) ?? 0) + 1);
      dist.set(k, m);
    }
  }
  for (const [k, m] of dist) {
    if (m.size <= 12 && m.size < all.length) {
      console.log(`distinct ${k}:`, JSON.stringify([...m.entries()]));
    } else {
      console.log(`distinct ${k}: ${m.size} values`);
    }
  }
} else if (cmd === 'latest') {
  for (const id of validateIds(args, MAX_LATEST_IDS)) {
    const path = latestPath(id); // validated and URL-encoded
    const res = await http.request<LatestBody>('GET', path);
    show(`GET ${path}`, res);
    saveFixture(`asset-latest-${id}.json`, 'GET', path, res, config.token);
    if (res.ok && res.body) {
      console.log(
        `  time=${res.body.data.time} keys=${Object.keys(res.body.data.parameters).length}`,
      );
    }
  }
} else if (cmd === 'bulk') {
  const ids = fleet ? [] : validateIds(args, MAX_BULK_IDS);
  // One call, no retry, no loop.
  const res = fleet ? await client.bulkLatestFleet(1, 500) : await client.bulkLatestById(ids);
  const mode = fleet ? 'fleet' : 'id';
  show(`POST /assets/telemetry/latest/query (${mode} mode)`, res);
  saveFixture(
    `bulk-latest-${mode}-mode.json`,
    'POST',
    '/assets/telemetry/latest/query',
    res,
    config.token,
  );
  if (res.ok && res.body) {
    for (const r of res.body.data) {
      console.log(
        `  ${r.asset_id} success=${String(r.success)}`,
        r.data ? `time=${r.data.time} keys=${Object.keys(r.data.parameters).length}` : '',
      );
    }
  }
} else if (cmd === 'fleet-watch') {
  // Exactly 4 fleet-mode calls (page 1, limit 500), 60 s apart. Needs --fleet. Stops on the first failure.
  if (!fleet) throw new Error('fleet-watch needs --fleet');
  const RUNS = 4;
  const GAP_MS = 60_000;
  const runs: RawRow[][] = [];
  let lastStatus = 0;
  let lastRateLimit: DatomsResponse['rateLimit'] = {};
  for (let i = 1; i <= RUNS; i++) {
    if (i > 1) await new Promise((resolve) => setTimeout(resolve, GAP_MS));
    const res = await client.bulkLatestFleet(1, 500);
    show(`fleet run ${i}`, res);
    lastStatus = res.status;
    lastRateLimit = res.rateLimit;
    saveFixture(
      `bulk-fleet-page1-run${i}.json`,
      'POST',
      '/assets/telemetry/latest/query',
      res,
      config.token,
    );
    if (!res.ok || !res.body) break;
    const rows = res.body.data as RawRow[];
    runs.push(rows);
    console.log(
      `  rows=${rows.length} success=${rows.filter((r) => r.success).length} failed=${rows.filter((r) => !r.success).length} pagination=${JSON.stringify(res.body.pagination)}`,
    );
  }
  const list = JSON.parse(readFileSync(join(FIXTURES_DIR, 'assets-list-page1.json'), 'utf8')) as {
    body: { data: { id: string; category_name: string }[] };
  };
  const cat = new Map(list.body.data.map((a) => [String(a.id), a.category_name]));
  const categoryOf = (id: string) => cat.get(id) ?? 'unknown';
  const perAsset = cadence(runs);
  const allDeltas = perAsset.flatMap((a) => a.deltasSeconds);
  const neverUpdated = perAsset.filter((a) => !a.advanced.some(Boolean)).map((a) => a.assetId);
  const last = runs[runs.length - 1] ?? [];
  const nulls = nullStats(last, categoryOf);
  const summary = {
    runs: runs.length,
    gapSeconds: GAP_MS / 1000,
    deltaSeconds: {
      count: allDeltas.length,
      median: median(allDeltas),
      min: allDeltas.length ? Math.min(...allDeltas) : undefined,
      max: allDeltas.length ? Math.max(...allDeltas) : undefined,
    },
    neverUpdated,
    perAsset: perAsset.map((a) => ({ ...a, category: categoryOf(a.assetId) })),
    nullsByCategory: nulls,
  };
  const meta = {
    endpoint: '/assets/telemetry/latest/query',
    method: 'POST',
    date: new Date().toISOString(),
    status: lastStatus,
    rateLimit: lastRateLimit,
  };
  writeFileSync(
    fixturePath('bulk-fleet-summary.json'),
    JSON.stringify({ meta, body: summary }, null, 2) + '\n',
  );
  console.log('delta seconds', JSON.stringify(summary.deltaSeconds));
  console.log('never updated', JSON.stringify(neverUpdated));
  for (const a of perAsset) {
    console.log(
      `  ${a.assetId} [${categoryOf(a.assetId)}] advanced=${JSON.stringify(a.advanced)} deltas=${JSON.stringify(a.deltasSeconds)}`,
    );
  }
  for (const [c, n] of Object.entries(nulls)) {
    console.log(
      `${c}: assets=${n.assets} keys=${n.keys} nulls=${n.nullCount}/${n.valueCount} neverNull=${n.neverNull.length} alwaysNull=${n.alwaysNull.length}`,
    );
    console.log(`  neverNull: ${JSON.stringify(n.neverNull)}`);
    console.log(`  alwaysNull: ${JSON.stringify(n.alwaysNull)}`);
  }
} else if (cmd === 'events') {
  // One window, at most MAX_EVENTS_PAGES calls, no retry, no loop.
  const window = eventsWindowOfHours(parseEventsHours(argv));
  for (let page = 1; page <= MAX_EVENTS_PAGES; page++) {
    const res = await client.listEventsPage(window, page);
    show(`GET /events page ${page}`, res);
    if (record) {
      saveFixture(
        `events-list-recorded-page${page}.json`,
        'GET',
        eventsListQuery(window, page, Date.now()),
        res,
        config.token,
      );
    }
    if (!res.ok || !res.body) break;
    showEvents(res.body);
    const totalPages = res.body.pagination?.total_pages ?? page;
    if (page >= totalPages || eventRows(res.body).length === 0) break;
  }
} else if (cmd === 'sites') {
  // One walk, at most MAX_SITES_PAGES calls, no retry, no loop.
  for (let page = 1; page <= MAX_SITES_PAGES; page++) {
    const res = await client.listSitesPage(page, SITES_PAGE_LIMIT);
    show(`GET /sites page ${page}`, res);
    if (record) {
      saveFixture(
        `sites-list-recorded-page${page}.json`,
        'GET',
        sitesListQuery(page, SITES_PAGE_LIMIT),
        res,
        config.token,
      );
    }
    if (!res.ok || !res.body) break;
    showSites(res.body);
    const totalPages = res.body.pagination?.total_pages ?? page;
    if (page >= totalPages || siteRows(res.body).length === 0) break;
  }
} else if (cmd === 'event' || cmd === 'asset-events' || cmd === 'site-events') {
  // Exactly one call. These paths are CLI only (ADR 0015 section 1): the product reads GET /events only.
  const [id] = args;
  if (!id || args.length !== 1) throw new Error(`${cmd} needs exactly one id`);
  const path =
    cmd === 'event'
      ? eventPath(id)
      : cmd === 'asset-events'
        ? assetEventsPath(id, eventsWindowOfHours(parseEventsHours(argv)))
        : siteEventsPath(id, eventsWindowOfHours(parseEventsHours(argv)));
  const res = await http.request<RawEventsList>('GET', path);
  show(`GET ${path.split('?')[0]}`, res);
  // The single-event answer carries one event object in `data`, not a list.
  const one = (res.body as { data?: unknown } | undefined)?.data;
  if (res.ok && res.body) {
    showEvents(Array.isArray(one) ? res.body : ({ data: [one] } as unknown as RawEventsList));
  }
} else {
  console.log(
    'usage: live.ts list | latest <id>... | bulk <id>... | fleet-watch --fleet | sites [--record] | events --hours N [--record] | event <id> | asset-events <id> --hours N | site-events <id> --hours N',
  );
  process.exitCode = 1;
}
