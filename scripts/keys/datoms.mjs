// `pnpm keys:check datoms`: the DATOMS key, with the calls of the live CLI (`packages/datoms-client`, `pnpm live`:
// list, bulk <one id>, sites, events --hours 1), each ONCE, page 1 only, through `DatomsClient` and the client's own
// `BudgetTracker`. One call per key permission (Q77), at most CALL_CAPS.datoms calls in all.
//
// Never `data/latest` (ADR 0010: the client has no such method, and the transport refuses the path), never fleet
// mode, never a loop, never a retry, and no fixture is written (the CLI's `list` saves one; this check does not).
// Live mode is switched on for this one run, inside this process, after a typed confirmation (or --yes): the
// DATOMS_LIVE of your .env or shell is not read.
import {
  BudgetTracker,
  DATOMS_HOST,
  DatomsClient,
  assertLive,
  eventRows,
  loadDatomsConfig,
  siteRows,
} from '../../packages/datoms-client/dist/index.js';
import { CALL_CAPS, describeError, guardedFetch, readEnv } from './lib.mjs';

const NAMES = ['DATOMS_TOKEN', 'DATOMS_ORG_ID', 'DATOMS_BASE_URL', 'DATOMS_MAX_SHARE_CEILING', 'APP_ENV'];
const SECRETS = ['DATOMS_TOKEN'];
/** The values no line may show (the org id is public, but a check prints names, never values). */
const VALUE_NAMES = ['DATOMS_TOKEN', 'DATOMS_ORG_ID', 'DATOMS_BASE_URL'];
/** The word to type before the live calls. */
export const DATOMS_CONFIRM_WORD = 'DATOMS';
/** Rows asked for on page 1 of the Asset List and of List Sites: enough to count, small to read. */
const PAGE_ROWS = 50;
/** The local and dev share ceiling (docs/04), used when DATOMS_MAX_SHARE_CEILING is not set. */
const DEFAULT_CEILING = 0.1;

/** The per-asset latest path (`.../data/latest`, `/DATA/Latest/` and the like): never sent by this check. */
export const refusesLatest = (url) => /\/data\/latest\/?$/i.test(url.pathname);

/** What the configuration can say about the key (Q77): only APP_ENV=prod names the contract key. */
export function keyKindOf(appEnv) {
  if (appEnv === 'prod') return { kind: 'prod', text: 'the contract (prod) key: APP_ENV is prod' };
  return {
    kind: 'unknown',
    text:
      'not detectable: no setting says whether DATOMS_TOKEN is the non-prod key or the contract (prod) key ' +
      '(Q77, Q811). A laptop should hold the non-prod key; the contract key only with the go of Ahmed (Q359)',
  };
}

function ceilingOf(raw) {
  const n = Number(raw);
  return raw !== undefined && Number.isFinite(n) && n >= 0.001 && n <= 1 ? n : undefined;
}

/** A refusal in words: the status, DATOMS' short code, and what it usually means (runbook section 7.1). */
function refusal(res, endpointName) {
  const code = res.error?.code ? ` ${res.error.code}` : '';
  if (res.status === 401) return `HTTP 401${code}: the key is refused (expired, revoked or mistyped)`;
  if (res.status === 403) {
    return `HTTP 403${code}: the key lacks the ${endpointName} permission, or DATOMS_ORG_ID is not the key's organisation (Q77)`;
  }
  return `HTTP ${res.status}${code}: unexpected answer`;
}

function limitsOf(rl) {
  const n = (v) => (v !== undefined && /^\d{1,12}$/.test(v) ? v : undefined);
  const remaining = n(rl?.remaining);
  const limit = n(rl?.limit);
  return remaining !== undefined && limit !== undefined ? `; rate limit: ${remaining} of ${limit} left` : '';
}

export async function checkDatoms({ env, fetch, report, redactor, counter, explicit, yes, confirm, now }) {
  const view = readEnv(env, { names: NAMES, secretNames: SECRETS, valueNames: VALUE_NAMES }, redactor);
  const ids = ['assets', 'bulk', 'sites', 'events'].map((s) => `datoms.${s}`);
  if (view.DATOMS_TOKEN === undefined && view.DATOMS_ORG_ID === undefined) {
    const message = 'not configured: DATOMS_TOKEN and DATOMS_ORG_ID are not set';
    if (explicit) report.fail('datoms.config', message);
    else report.skip('datoms.config', message);
    return;
  }

  // 1. The configuration, with live mode on for this run only. The messages name variables, never values.
  let config;
  try {
    config = loadDatomsConfig({
      DATOMS_BASE_URL: view.DATOMS_BASE_URL,
      DATOMS_ORG_ID: view.DATOMS_ORG_ID,
      DATOMS_TOKEN: view.DATOMS_TOKEN,
      DATOMS_LIVE: 'true',
    });
    assertLive(config);
  } catch (error) {
    report.fail('datoms.config', error instanceof Error ? error.message : 'invalid configuration');
    for (const id of ids) report.skip(id, 'needs a valid configuration');
    return;
  }
  let ceiling = ceilingOf(view.DATOMS_MAX_SHARE_CEILING);
  const ceilingNote =
    ceiling === undefined
      ? `DATOMS_MAX_SHARE_CEILING is not a number from 0.001 to 1, so this run uses ${DEFAULT_CEILING} (the worker would refuse to start)`
      : 'DATOMS_MAX_SHARE_CEILING is set';
  ceiling ??= DEFAULT_CEILING;
  report.pass('datoms.config', `DATOMS_TOKEN and DATOMS_ORG_ID are set, the base URL is the allowed host; ${ceilingNote}`);

  const kind = keyKindOf(view.APP_ENV);
  report.info(`key kind: ${kind.text}`);
  report.warn(
    'if this is the contract (prod) key, these calls spend the per-key request limits and events quota of prod, ' +
      'which the prod worker shares, and bulk credits are organisation-wide (Q359, Q77). Never run it in a loop.',
  );

  // 2. The typed confirmation.
  const calls = ids.length;
  if (!yes) {
    const ok = await confirm(
      `Type ${DATOMS_CONFIRM_WORD} to send at most ${calls} live calls with this key (anything else cancels): `,
      DATOMS_CONFIRM_WORD,
    );
    if (!ok) {
      for (const id of ids) report.skip(id, 'not confirmed: nothing was sent');
      return;
    }
  }

  // 3. Four calls, each through the budget tracker first (the share in use is the ceiling, as in the worker).
  const budget = new BudgetTracker({ fleetSize: 0, maxShare: ceiling, maxShareCeiling: ceiling, now });
  const client = new DatomsClient(
    config,
    guardedFetch({
      fetch,
      counter,
      methods: ['GET', 'POST'],
      hosts: [DATOMS_HOST],
      redactor,
      // The per-asset latest endpoint is CLI-only (ADR 0010) and never part of a key check, in any case and with
      // or without a trailing slash.
      refusePath: refusesLatest,
    }),
  );
  let stopped = false;
  const step = async (id, group, credits, endpointName, send, describe) => {
    if (stopped) return report.skip(id, 'not sent: DATOMS asked this run to wait (429)');
    const decision = budget.check(credits, group);
    if (!decision.allowed) return report.skip(id, `not sent: the budget tracker says wait (${decision.reason})`);
    counter.step(1);
    let res;
    try {
      res = await send();
    } catch (error) {
      budget.record(now(), 0, 1, group);
      if (counter.hit) return report.fail(id, 'the call cap was reached before this call');
      if (counter.refused) return report.fail(id, 'a request this check never makes was refused (nothing was sent)');
      const text = error instanceof Error && error.name === 'DatomsNetworkError' ? error.message : describeError(error);
      return report.fail(id, `no answer: ${text}`);
    }
    budget.record(now(), res.ok ? credits : 0, 1, group);
    budget.applyHeaders(res.rateLimit, group);
    if (res.status === 429) {
      const wait = /^\d{1,6}$/.test(res.rateLimit.retryAfter ?? '') ? `, Retry-After ${res.rateLimit.retryAfter} s` : '';
      budget.blockUntil(group, now() + 60_000);
      stopped = true;
      return report.fail(id, `HTTP 429: rate limited${wait}; nothing more is sent in this run`);
    }
    if (!res.ok) return report.fail(id, refusal(res, endpointName));
    return report.pass(id, `HTTP ${res.status}: ${describe(res.body)}${limitsOf(res.rateLimit)}`);
  };

  let firstId;
  await step('datoms.assets', 'assets', 0, 'Asset List', () => client.listAssets(1, PAGE_ROWS), (body) => {
    const rows = Array.isArray(body?.data) ? body.data : [];
    const first = rows.find((a) => typeof a?.id === 'string' || typeof a?.id === 'number');
    if (first) firstId = String(first.id);
    const total = Number.isInteger(body?.pagination?.total) ? body.pagination.total : 'not reported';
    return `the Asset List answered: ${total} assets in the organisation, ${rows.length} rows on page 1`;
  });
  if (firstId === undefined) {
    report.skip('datoms.bulk', 'needs one asset id from the Asset List');
  } else {
    await step('datoms.bulk', 'bulk', 1, 'bulk telemetry', () => client.bulkLatestById([firstId]), (body) => {
      const rows = Array.isArray(body?.data) ? body.data : [];
      const ok = rows.filter((r) => r?.success === true).length;
      return `the bulk query answered in id mode for 1 asset: ${rows.length} row, ${ok} with success`;
    });
  }
  await step('datoms.sites', 'sites', 0, 'List Sites', () => client.listSitesPage(1, PAGE_ROWS), (body) => {
    const total = Number.isInteger(body?.pagination?.total) ? body.pagination.total : 'not reported';
    return `List Sites answered: ${total} sites, ${siteRows(body).length} rows on page 1`;
  });
  const end = now();
  await step(
    'datoms.events',
    'events',
    0,
    'Customer Events',
    () => client.listEventsPage({ from: new Date(end - 3_600_000), to: new Date(end) }, 1, end),
    (body) => `Customer Events answered: ${eventRows(body).length} events in the last hour on page 1`,
  );
  report.info(
    `datoms calls: ${counter.count} of at most ${CALL_CAPS.datoms} (Asset List, bulk in id mode for one asset, List Sites, Customer Events; page 1 each; never data/latest; no fixture written)`,
  );
}
