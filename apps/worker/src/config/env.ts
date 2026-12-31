import {
  DatabaseConfigError,
  assertDirectConnection,
  assertEntraUrl,
  parseDatabaseAuth,
  resolveDatabaseUrl,
  type DatabaseAuth,
} from '@nexus/db';
import {
  AUTODESK_ENV,
  AUTODESK_OSS_ENV,
  AUTODESK_REGIONS,
  OSS_BUCKETS_MAX,
  parseOssBuckets,
} from '@nexus/connectors-autodesk-forma';
import { hideSecretValues, logLevelEnvSchema, REDACTED, type LogLevel } from '@nexus/shared';
import { z } from 'zod';

/**
 * Environment of the worker, validated once at startup (docs/04 "Environment variables").
 * Only what the worker uses today. In Azure the secrets arrive as variables too: Container Apps fills them
 * from Key Vault references (infra/modules/containerApps.bicep), so no code reads the vault.
 */
const blankToUndefined = (v: unknown): unknown => (v === '' ? undefined : v);

const envSchema = z.object({
  APP_ENV: z.enum(['local', 'dev', 'prod']),
  // info (default), debug or verbose; never below info (packages/shared log-level.ts).
  LOG_LEVEL: logLevelEnvSchema,
  // Hard ceiling on budget.max_share (ADR 0005). Blank counts as unset. Range checked in [0.001, 1]
  // (a tiny value such as 5e-324 would silently stop all polling, so it fails at start-up instead).
  DATOMS_MAX_SHARE_CEILING: z.preprocess(
    blankToUndefined,
    z.coerce.number().min(0.001).max(1).optional(),
  ),
  // The contract's monthly credit allowance (Q5). Blank counts as unset: no monthly bound. Otherwise a finite number
  // above 0 (fails at start-up), passed to the budget tracker (docs/07 section 4 item 2).
  DATOMS_MONTHLY_CREDIT_ALLOWANCE: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.coerce.number().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  ),
  // ADR 0015 section 2 (D21-03d security review L4): outside prod a LIVE worker reads DATOMS Customer Events only with
  // this opt-in. Strict: 'true' or 'false' (blank counts as unset = 'false'); any other value fails the boot. Never set
  // in the default dev pipeline, the GitHub Actions workflows or the Bicep app settings: set by hand for a live check.
  DATOMS_EVENTS_NONPROD: z.preprocess(blankToUndefined, z.enum(['true', 'false']).default('false')),
  DATABASE_POOL_MAX: z.preprocess(
    blankToUndefined,
    z.coerce.number().int().min(1).max(100).default(10),
  ),
  // P2-48b (05 section 7.2a): a building outline whose centroid is farther than this many metres from its project's
  // boundary (or point) is not stored (too_far_from_project); a project with neither stores none (no_project_point,
  // Q767). Whole metres, 100 to 100,000. Blank: 5000.
  SPATIAL_MAX_SHAPE_DISTANCE_M: z.preprocess(
    blankToUndefined,
    z.coerce.number().int().min(100).max(100_000).default(5000),
  ),
  // P2-48c (Q764): the Autodesk shape reader is built only with the Autodesk source AND this set to 'true'. It stays
  // 'false' until the spike P2-41a has confirmed the transform to WGS 84 (Q681). Strict: 'true' or 'false' (blank
  // counts as unset = 'false'); any other value fails the boot.
  AUTODESK_SHAPE_READER_ENABLED: z.preprocess(
    blankToUndefined,
    z.enum(['true', 'false']).default('false'),
  ),
  // P2-OSS (ADR 0027): the Forge buckets to read, a comma list of bucket keys (3 to 128 of a-z, 0-9, -, _ and .),
  // at most 20. Blank: no bucket source. Needs the five AUTODESK_* variables (the same APS application).
  AUTODESK_OSS_BUCKETS: z.preprocess(
    blankToUndefined,
    z
      .string()
      .max(3000)
      .transform((value) => parseOssBuckets(value))
      .refine(
        (list) => list.invalid.length === 0,
        'a bucket key is 3 to 128 characters of a-z, 0-9, -, _ and . (a comma list)',
      )
      .refine((list) => list.keys.length <= OSS_BUCKETS_MAX, `at most ${OSS_BUCKETS_MAX} buckets`)
      .transform((list) => list.keys)
      .optional(),
  ),
  // P2-OSS: the region of the buckets' converted copies (Model Derivative's region header): one of AUTODESK_REGIONS.
  // Blank: US, Autodesk's default.
  AUTODESK_OSS_REGION: z.preprocess(
    (value) => (typeof value === 'string' ? blankToUndefined(value.trim().toUpperCase()) : value),
    z.enum(AUTODESK_REGIONS).optional(),
  ),
});

export interface WorkerConfig {
  appEnv: 'local' | 'dev' | 'prod';
  /** `LOG_LEVEL`: which lines the process writes. `info` unless set. */
  logLevel: LogLevel;
  database: {
    /** The worker's own login (nexus_worker role). Contains credentials when the URL has them: never log it. */
    url: string;
    /**
     * How the worker signs in: the URL as it is, or (DATABASE_AUTH=entra, Azure) a Microsoft Entra token of
     * its managed identity as the password of each new connection (docs/06 section 9). Unset (tests that
     * build a config by hand): read from DATABASE_AUTH by @nexus/db, which is the URL as it is by default.
     */
    auth?: DatabaseAuth;
    poolMax: number;
    /** True when DATABASE_URL stood in for WORKER_DATABASE_URL (APP_ENV=local only). */
    fellBack: boolean;
  };
  /**
   * Upper bound for `budget.max_share` (ADR 0005): the effective share is min(setting, ceiling). It
   * comes from the environment, not from core.setting, because `nexus_api` can write that table.
   * Required in every environment; prod sets 1 explicitly (S8-01).
   */
  maxShareCeiling: number;
  /** `DATOMS_MONTHLY_CREDIT_ALLOWANCE` (Q5): credits per month, or undefined when unset (no monthly bound). */
  monthlyCreditAllowance: number | undefined;
  /**
   * `DATOMS_EVENTS_NONPROD=true`: outside prod, a live worker may call the DATOMS events endpoint (ADR 0015 section 2,
   * D21-03d security review L4). Ignored in prod and in fixtures mode.
   */
  eventsNonProd: boolean;
  /**
   * The Autodesk service account of the model source (P2-28, P2-29; Q706), from the five `AUTODESK_*` variables of
   * docs/04, by name. `AUTODESK_CLIENT_SECRET` and `AUTODESK_SERVICE_ACCOUNT_PRIVATE_KEY` are SECRETS: they are read
   * by name only and a logged config shows `[redacted]` for them (`readAutodeskEnv`, P2-SEC). Absent when none of
   * the five is set: then there is no model source and `bim-source-sync` is not registered. Some but not all set
   * fails the start-up.
   */
  autodesk?: { env: Readonly<Record<string, string>> };
  /**
   * `SPATIAL_MAX_SHAPE_DISTANCE_M` (P2-48b): the distance limit of the building shape fill, in metres. Always set by
   * `loadWorkerConfig` (5000 unless the variable says otherwise); optional only for configs built by hand in tests.
   */
  spatialMaxShapeDistanceM?: number;
  /**
   * `AUTODESK_SHAPE_READER_ENABLED=true` (P2-48c, Q764): with the Autodesk source configured, the shape fill reads
   * through the Autodesk shape reader. False (the default) until the spike confirms the transform; ignored with no
   * Autodesk source. Optional only for configs built by hand in tests (absent = false).
   */
  autodeskShapeReaderEnabled?: boolean;
  /**
   * P2-OSS (ADR 0027): the Forge bucket source, from `AUTODESK_OSS_BUCKETS` and `AUTODESK_OSS_REGION`. Absent when no
   * bucket is set: then the bucket source is not built and its job is not registered. Buckets without the five
   * `AUTODESK_*` variables fail the start-up.
   */
  autodeskOss?: { buckets: readonly string[]; region?: string };
}

export class WorkerConfigError extends Error {}

/** The five variables of the Autodesk service account, by name (the connector's own list, as in the API). */
export const AUTODESK_ENV_NAMES: readonly string[] = Object.values(AUTODESK_ENV);

/**
 * The Autodesk variables (Q706): none set (blank counts as unset), no model source; all five set, the connector's
 * environment; anything between, a start-up error that names the missing variables and never a value. Whether the
 * values themselves are right (a PEM key, an RSA key) is checked by the connector's factory when the worker starts.
 */
export function readAutodeskEnv(
  env: NodeJS.ProcessEnv,
): { env: Readonly<Record<string, string>> } | undefined {
  const set = AUTODESK_ENV_NAMES.filter((name) => (env[name] ?? '').trim() !== '');
  if (set.length === 0) return undefined;
  const missing = AUTODESK_ENV_NAMES.filter((name) => !set.includes(name));
  if (missing.length > 0) {
    throw new WorkerConfigError(
      `Invalid environment:\n  ${missing.join(', ')}: not set. The Autodesk service account needs all of ${AUTODESK_ENV_NAMES.join(', ')}, or none of them (then the model source sync does not run)`,
    );
  }
  return { env: redactedAutodeskEnv(env) };
}

/** The two Autodesk variables that are secrets (P2-SEC): the APS application's secret and the private key. */
export const AUTODESK_SECRET_ENV_NAMES: readonly string[] = [
  AUTODESK_ENV.clientSecret,
  AUTODESK_ENV.privateKey,
];

/** What a logged config shows in place of a secret (the shared redactor's word). */
export { REDACTED };

/**
 * The five variables, readable by name (`env.AUTODESK_CLIENT_SECRET`, as the connector's factory reads them), but a
 * logged config never prints the two secrets (P2-SEC, Q795; like the private fields of `AutodeskSignInClient`):
 * `hideSecretValues` of `@nexus/shared`, the same redactor the API uses for its `config.autodesk.env`.
 */
function redactedAutodeskEnv(env: NodeJS.ProcessEnv): Readonly<Record<string, string>> {
  const values: Record<string, string> = {};
  for (const name of AUTODESK_ENV_NAMES) values[name] = env[name]!;
  return hideSecretValues<string>(values, AUTODESK_SECRET_ENV_NAMES);
}

export function loadWorkerConfig(env: NodeJS.ProcessEnv): WorkerConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join('.') || '(env)'}: ${i.message}`);
    throw new WorkerConfigError(`Invalid environment:\n  ${problems.join('\n  ')}`);
  }
  const ceiling = parsed.data.DATOMS_MAX_SHARE_CEILING;
  if (ceiling === undefined) {
    // Required in EVERY environment (S8-01, #42 review L1): a silent default of 1 would let a forgotten
    // variable give a non-prod worker the whole organisation's DATOMS quota. Prod sets 1 explicitly.
    // The other half of the guard (DATOMS_LIVE=true needs poll.subset_external_ids outside prod) is checked
    // against the database at the start of every poll tick (poll/poll-settings.ts assertLiveScope).
    const live = env['DATOMS_LIVE'] === 'true' ? '; DATOMS_LIVE=true is refused without it' : '';
    throw new WorkerConfigError(
      `Invalid environment:\n  DATOMS_MAX_SHARE_CEILING: required in every environment (a number from 0.001 to 1: 1 in prod, e.g. 0.1 elsewhere)${live}`,
    );
  }
  let database;
  let databaseAuth: DatabaseAuth;
  try {
    // WORKER_DATABASE_URL; falls back to DATABASE_URL only when APP_ENV=local (see @nexus/db urls.ts).
    database = resolveDatabaseUrl(env, 'worker');
    // The leader lock is a session advisory lock: through PgBouncer (6432) two workers could both
    // hold it. Refused at start-up, naming the variable that was actually used.
    assertDirectConnection(database.url, database.variable);
    // DATABASE_AUTH (default: the URL as it is). The entra mode has its own rules for the URL.
    databaseAuth = parseDatabaseAuth(env);
    if (databaseAuth.mode === 'entra') assertEntraUrl(database.url, database.variable);
  } catch (error) {
    if (error instanceof DatabaseConfigError)
      throw new WorkerConfigError(`Invalid environment:\n  ${error.message}`);
    throw error;
  }
  const autodesk = readAutodeskEnv(env);
  const buckets = parsed.data.AUTODESK_OSS_BUCKETS ?? [];
  if (buckets.length > 0 && !autodesk) {
    throw new WorkerConfigError(
      `Invalid environment:\n  ${AUTODESK_OSS_ENV.buckets}: set, but the Autodesk service account is not. The bucket source needs ${AUTODESK_ENV_NAMES.join(', ')} too`,
    );
  }
  const autodeskOss =
    buckets.length > 0
      ? {
          buckets,
          ...(parsed.data.AUTODESK_OSS_REGION !== undefined
            ? { region: parsed.data.AUTODESK_OSS_REGION }
            : {}),
        }
      : undefined;
  // Fixtures must never be written as current data in prod (L4): prod only runs against the real DATOMS API.
  if (parsed.data.APP_ENV === 'prod' && env['DATOMS_LIVE'] !== 'true') {
    throw new WorkerConfigError(
      'Invalid environment:\n  DATOMS_LIVE: must be "true" when APP_ENV is prod (the worker never runs on fixtures in prod)',
    );
  }
  return {
    maxShareCeiling: ceiling,
    monthlyCreditAllowance: parsed.data.DATOMS_MONTHLY_CREDIT_ALLOWANCE,
    eventsNonProd: parsed.data.DATOMS_EVENTS_NONPROD === 'true',
    spatialMaxShapeDistanceM: parsed.data.SPATIAL_MAX_SHAPE_DISTANCE_M,
    autodeskShapeReaderEnabled: parsed.data.AUTODESK_SHAPE_READER_ENABLED === 'true',
    appEnv: parsed.data.APP_ENV,
    logLevel: parsed.data.LOG_LEVEL,
    database: {
      url: database.url,
      auth: databaseAuth,
      poolMax: parsed.data.DATABASE_POOL_MAX,
      fellBack: database.fellBack,
    },
    ...(autodesk ? { autodesk } : {}),
    ...(autodeskOss ? { autodeskOss } : {}),
  };
}

export const WORKER_CONFIG = Symbol('WORKER_CONFIG');
