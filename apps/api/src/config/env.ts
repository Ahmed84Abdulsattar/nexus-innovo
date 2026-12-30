import { isIP } from 'node:net';
import {
  assertDirectConnection,
  assertEntraUrl,
  databaseAuthEnvShape,
  databaseAuthFromEnv,
  DatabaseConfigError,
  isLocalHost,
  requireTlsUnlessLocal,
  type DatabaseAuth,
} from '@nexus/db';
import {
  BUILDING_SHAPES_MAX_PROJECTS_MAX,
  BUILDING_SHAPES_MAX_PROJECTS_MIN,
  BUILDING_SHAPES_MIN_SCALE_MAX,
  BUILDING_SHAPES_MIN_SCALE_MIN,
  hideSecretValues,
  logLevelEnvSchema,
  type LogLevel,
} from '@nexus/shared';
import { z } from 'zod';
import {
  AUTODESK_ENV,
  MAX_REPLICAS_WITHOUT_SHARED_COUNT,
  ONE_FILE_VIEWER_TOKEN_CHOICES,
  VIEWER_TOKEN_CHOICES,
  type ViewerTokenChoice,
} from '../modules/bim/autodesk/viewer-token-choices.js';
import { devModeProblems } from './dev-mode-guards.js';

/** The two Autodesk variables that are secrets: hidden in a logged config (Q795). */
const AUTODESK_SECRET_NAMES: readonly string[] = [
  AUTODESK_ENV.clientSecret,
  AUTODESK_ENV.privateKey,
];

/**
 * Environment of the API, validated once at startup (docs/04 "Environment variables").
 * Only the variables the API uses today are listed; later tasks add their own.
 * In Azure the secrets arrive here too: Container Apps fills the variables from Key Vault references
 * (infra/modules/containerApps.bicep), so no code reads the vault and there is no KEY_VAULT_URI.
 */
/** `VAR=` in a copied .env.example means "not set". */
const blankToUndefined = (v: unknown): unknown => (v === '' ? undefined : v);

/** An optional text value; blank or whitespace-only counts as not set. */
const optionalSecret = z.preprocess(
  (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
  z.string().trim().optional(),
);

/** The one JWKS endpoint of a tenant. Outside local development nothing else is accepted. */
function derivedJwksUrl(tenantId: string): string {
  return `https://login.microsoftonline.com/${tenantId.toLowerCase()}/discovery/v2.0/keys`;
}

/** One CORS origin: scheme + host (+ port), nothing else, no wildcard. */
function parseOrigins(raw: string, appEnv: string): { origins: string[]; problems: string[] } {
  const origins: string[] = [];
  const problems: string[] = [];
  for (const item of raw.split(',').map((o) => o.trim())) {
    if (item === '') continue;
    let url: URL | undefined;
    try {
      url = new URL(item);
    } catch {
      /* reported below */
    }
    if (item.includes('*') || url === undefined || url.origin !== item) {
      problems.push(
        `"${item}" is not a plain origin like https://nexus.example (no wildcard, path or trailing slash)`,
      );
    } else if (url.protocol !== 'https:' && !(appEnv === 'local' && url.protocol === 'http:')) {
      problems.push(`"${item}" must be https (http is allowed only when APP_ENV=local)`);
    } else {
      origins.push(item);
    }
  }
  return { origins, problems };
}

/**
 * TRUST_PROXY (Q46, answered 2026-10-19): off, a hop count of exactly 1 or 2, or the addresses/CIDRs
 * of the proxies in front of the API.
 * - 1 = Azure Container Apps ingress with nothing in front of it; 2 = Front Door or App Gateway
 *   added later. Unset locally.
 * - Fastify 5 itself treats a number as "trust nobody" (it fails closed). A hop count is therefore
 *   turned into a trust function in createHttpAdapter (security.ts): the connecting peer and the
 *   next N-1 addresses in X-Forwarded-For are proxies; the next one is the client. It is only safe
 *   when the ingress is the one way in, which holds on Container Apps.
 * - "true" is refused (any client could choose its address through X-Forwarded-For).
 */
function parseTrustProxy(raw: string | undefined): { value: TrustProxy; problem?: string } {
  const v = (raw ?? '').trim().toLowerCase();
  if (v === '' || v === 'false') return { value: false };
  if (v === '1' || v === '2') return { value: v === '1' ? 1 : 2 };
  const list = v.split(',').map((a) => a.trim());
  const ok = list.every((a) => {
    const [addr, bits, ...rest] = a.split('/');
    if (rest.length > 0 || addr === undefined || isIP(addr) === 0) return false;
    // IPv4-mapped notation hides an IPv4 range inside IPv6; write the IPv4 range instead.
    if (/^::ffff:/i.test(addr)) return false;
    if (bits === undefined) return true;
    // Wide ranges would trust (nearly) every address, which is the same as "true": at least /8
    // for IPv4 and /32 for IPv6. A proxy network is never wider than that.
    const min = isIP(addr) === 4 ? 8 : 32;
    return (
      /^\d{1,3}$/.test(bits) && Number(bits) >= min && Number(bits) <= (isIP(addr) === 4 ? 32 : 128)
    );
  });
  return ok
    ? { value: list }
    : {
        value: false,
        problem:
          'use false, a hop count of 1 or 2, or a comma-separated list of proxy IP addresses or CIDRs (IPv4 not wider than /8, IPv6 not wider than /32, no ::ffff: notation; not true, no other number)',
      };
}

const CONNECTION_STRING_SHAPE =
  'must look like InstrumentationKey=<guid>;IngestionEndpoint=https://<region>.in.applicationinsights.azure.com/ (value not shown); leave it blank for no telemetry';
/** The keys Azure writes. Any other key (EndpointSuffix, Authorization, ...) could move the endpoint. */
const CONNECTION_STRING_KEYS = new Set([
  'instrumentationkey',
  'ingestionendpoint',
  'liveendpoint',
  'applicationid',
]);

/**
 * Reads an Application Insights connection string (`Key=value` pairs with `;` between them) and builds the
 * one that is handed to the SDK: `InstrumentationKey=<guid>;IngestionEndpoint=<origin>/` and nothing else.
 *
 * Telemetry may only go to Azure Monitor, and the SDK must see exactly what was checked here. A string is
 * parsed in more than one way (first or last duplicate wins, spaces around a key kept or not, an
 * `EndpointSuffix` that rewrites the endpoint), so the raw value is never passed on. Refused: a key that occurs
 * twice, a key Azure does not write, a part without `=`, and an endpoint that is not https on
 * `*.applicationinsights.azure.com` with the default port and no user name. The message never repeats the value.
 */
export function parseConnectionString(
  raw: string,
): { connectionString: string } | { problem: string } {
  const refused = { problem: CONNECTION_STRING_SHAPE };
  const pairs = new Map<string, string>();
  for (const part of raw.split(';')) {
    if (part.trim() === '') continue;
    const at = part.indexOf('=');
    if (at <= 0) return refused;
    const key = part.slice(0, at).trim().toLowerCase();
    if (!CONNECTION_STRING_KEYS.has(key) || pairs.has(key)) return refused;
    pairs.set(key, part.slice(at + 1).trim());
  }
  const key = z.guid().safeParse(pairs.get('instrumentationkey'));
  if (!key.success) return refused;
  let endpoint: URL;
  try {
    endpoint = new URL(pairs.get('ingestionendpoint') ?? '');
  } catch {
    return refused;
  }
  if (
    endpoint.protocol !== 'https:' ||
    endpoint.username !== '' ||
    endpoint.password !== '' ||
    endpoint.port !== '' ||
    !endpoint.hostname.toLowerCase().endsWith('.applicationinsights.azure.com')
  ) {
    return refused;
  }
  return {
    connectionString: `InstrumentationKey=${key.data.toLowerCase()};IngestionEndpoint=${endpoint.origin}/`,
  };
}

/**
 * With telemetry on, the OpenTelemetry SDK and the Azure Monitor distro also read their own variables: a
 * second exporter (OTEL_TRACES_EXPORTER, OTEL_EXPORTER_OTLP_ENDPOINT), switched-on instrumentations, or a JSON
 * configuration that replaces ours. None of them is set by the templates, so one that is present was added by
 * hand and could send request data somewhere else. OTEL_SERVICE_NAME is the only one allowed (a display name).
 */
export function telemetryEnvProblems(names: string[]): string[] {
  return names
    .filter(
      (n) => /^OTEL_(?!SERVICE_NAME$)/.test(n) || /^APPLICATIONINSIGHTS_CONFIGURATION_/.test(n),
    )
    .sort()
    .map(
      (n) =>
        `${n}: not allowed while APPLICATIONINSIGHTS_CONNECTION_STRING is set (it could change where telemetry goes or what is sent); remove it`,
    );
}

/** false, a hop count (1 or 2), or proxy addresses/CIDRs. */
export type TrustProxy = false | 1 | 2 | string[];

const envSchema = z
  .object({
    APP_ENV: z.enum(['local', 'dev', 'prod']),
    /** info (default), debug or verbose; never below info (packages/shared log-level.ts). */
    LOG_LEVEL: logLevelEnvSchema,
    AUTH_MODE: z.preprocess(blankToUndefined, z.enum(['entra', 'dev']).default('entra')),
    ENTRA_TENANT_ID: z.guid(),
    ENTRA_API_CLIENT_ID: z.guid(),
    /** The SPA (nexus-web) app id; tokens must come from it (azp). */
    ENTRA_WEB_CLIENT_ID: z.guid(),
    /** Identifier URI of nexus-api, e.g. api://nexus-api. */
    ENTRA_API_AUDIENCE: z.string().regex(/^api:\/\/.+/, 'must start with api://'),
    /**
     * Optional override, for tests and local development only. Outside APP_ENV=local it must be
     * unset or exactly the tenant's own JWKS URL, so the key source cannot be redirected.
     */
    ENTRA_JWKS_URL: z.preprocess(blankToUndefined, z.url().optional()),
    /**
     * The API's own database login (nexus_api role, docs/06 section 9). Never falls back to another
     * variable. The pool connects lazily, so the app starts without a reachable database.
     */
    DATABASE_URL: z
      .string()
      .refine((v) => /^postgres(ql)?:\/\/.+/.test(v), 'must be a postgres:// or postgresql:// URL'),
    DATABASE_POOL_MAX: z.preprocess(
      blankToUndefined,
      z.coerce.number().int().min(1).max(100).default(10),
    ),
    /**
     * DATABASE_AUTH (`password`, the default: DATABASE_URL as it is; `entra` in Azure: a Microsoft Entra
     * token of the app's managed identity is the password) and DATABASE_ENTRA_CLIENT_ID (docs/06 section 9; the
     * rules are in @nexus/db entra-auth.ts).
     */
    DATABASE_AUTH: databaseAuthEnvShape.DATABASE_AUTH,
    DATABASE_ENTRA_CLIENT_ID: databaseAuthEnvShape.DATABASE_ENTRA_CLIENT_ID,
    /**
     * Client id of the app's user-assigned identity in Container Apps (the templates set it). The one definition
     * of this setting in the API, and stricter than the plain text of databaseAuthEnvShape: here it must be a
     * GUID whenever it is set, because two things use it. It signs the telemetry in, and with DATABASE_AUTH=entra
     * it is the identity of the database sign-in when DATABASE_ENTRA_CLIENT_ID is not set.
     */
    AZURE_CLIENT_ID: z.preprocess(blankToUndefined, z.guid().optional()),
    /** Comma-separated browser origins allowed by CORS (docs/04). Unset: local gets the Vite dev server, elsewhere none. */
    CORS_ALLOWED_ORIGINS: z.preprocess(blankToUndefined, z.string().optional()),
    /** Requests per user (Entra oid) per minute, and per client address per minute (flood guard). */
    RATE_LIMIT_USER_PER_MINUTE: z.preprocess(
      blankToUndefined,
      z.coerce.number().int().min(1).max(100_000).default(600),
    ),
    RATE_LIMIT_IP_PER_MINUTE: z.preprocess(
      blankToUndefined,
      z.coerce.number().int().min(1).max(1_000_000).default(3000),
    ),
    /** TCP port the API listens on. docs/04: the web app expects http://localhost:3000 by default. */
    PORT: z.preprocess(blankToUndefined, z.coerce.number().int().min(1).max(65_535).default(3000)),
    /** Largest accepted request body in bytes. */
    BODY_LIMIT_BYTES: z.preprocess(
      blankToUndefined,
      z.coerce.number().int().min(1024).max(50_000_000).default(1_048_576),
    ),
    /**
     * Whether the API compresses its answers (compression.ts). `off` only when something in front of the API
     * is set to compress them instead (Q580): one place compresses, never both.
     */
    RESPONSE_COMPRESSION: z.preprocess(blankToUndefined, z.enum(['on', 'off']).default('on')),
    /**
     * The longest a CSV export request may take, read and send together, in seconds (export-send-limit.ts). The
     * read has its own deadline of 60 s inside it. The largest export is 50,000 rows of about 250 bytes, 12.5 MB:
     * 100 seconds at 1 Mbit/s uncompressed. The default of 230 s still finishes at about 435 kbit/s after a read of
     * a few seconds. It must stay below the request timeout of the ingress (believed to be about 240 s on Azure
     * Container Apps, to be confirmed on the first deploy), so a cut always comes from Nexus, with its log line
     * (docs/04, Q580). At most 540 s (9 minutes), so a wrong value cannot hold a slot for long.
     */
    EXPORT_MAX_SEND_SECONDS: z.preprocess(
      blankToUndefined,
      z.coerce.number().int().min(10).max(540).default(230),
    ),
    // Whitespace-only counts as unset, so it cannot satisfy the required-outside-local check.
    TRUST_PROXY: z.preprocess(
      (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
      z.string().optional(),
    ),
    /**
     * Optional. Set: request records go to Application Insights (common/observability/telemetry.ts).
     * Unset or blank: no telemetry code is loaded. Not a secret in Azure (the resource takes Entra tokens only).
     */
    APPLICATIONINSIGHTS_CONNECTION_STRING: z.preprocess(
      (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
      z.string().trim().optional(),
    ),
    /**
     * The referrer-restricted ArcGIS browser key (docs/09 section 1), served to signed-in users by
     * GET /v1/config. Optional: unset means the web shows "Map key not configured". The only
     * credential the API ever returns to a browser. Key Vault in Azure.
     */
    ARCGIS_API_KEY: z.preprocess(
      (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
      z.string().trim().optional(),
    ),
    /**
     * Building shapes on the portfolio map (P2-48a), served by GET /v1/config as `arcgis.buildingShapes`. Not
     * secrets. The portfolio map shows the outlines only when its scale is closer than 1 to MIN_SCALE and at most
     * MAX_PROJECTS projects are in view. The bounds are the contract's (`buildingShapesConfigSchema`): a value
     * outside them stops the API at start, it is never clipped.
     */
    MAP_BUILDING_SHAPES_MIN_SCALE: z.preprocess(
      blankToUndefined,
      z.coerce
        .number()
        .int()
        .min(BUILDING_SHAPES_MIN_SCALE_MIN)
        .max(BUILDING_SHAPES_MIN_SCALE_MAX)
        .default(10_000),
    ),
    MAP_BUILDING_SHAPES_MAX_PROJECTS: z.preprocess(
      blankToUndefined,
      z.coerce
        .number()
        .int()
        .min(BUILDING_SHAPES_MAX_PROJECTS_MIN)
        .max(BUILDING_SHAPES_MAX_PROJECTS_MAX)
        .default(4),
    ),
    /**
     * Autodesk (P2-38, ADR 0025): the APS application and its service account, for the viewer token of model
     * access. All optional HERE: with none of them the API starts and model access answers 503
     * `model_host_unavailable`. Secrets: Key Vault in Azure, never logged. Only
     * `apps/api/src/modules/bim/autodesk/` reads them, through the connector's sign-in client.
     */
    AUTODESK_CLIENT_ID: optionalSecret,
    AUTODESK_CLIENT_SECRET: optionalSecret,
    AUTODESK_SERVICE_ACCOUNT_ID: optionalSecret,
    AUTODESK_SERVICE_ACCOUNT_KEY_ID: optionalSecret,
    AUTODESK_SERVICE_ACCOUNT_PRIVATE_KEY: optionalSecret,
    /**
     * Which viewer token a browser gets (ADR 0025 decision 7, Q430). Not a secret. Blank or unset: the default
     * choice. Any other value that is not on the list stops the API at start (Q711), so a typo is never a silent
     * 503 of model access; the model host keeps its own check as the second line.
     */
    AUTODESK_VIEWER_TOKEN_CHOICE: z.preprocess(
      (v) => (typeof v === 'string' ? (v.trim() === '' ? undefined : v.trim()) : v),
      z.enum(VIEWER_TOKEN_CHOICES).optional(),
    ),
    /**
     * The largest number of API replicas that may run at once (Q780). Not a secret. Each replica keeps its own
     * count of Autodesk token exchanges, so each uses the API's exchange share divided by this number, and N
     * replicas together keep to the API's share. Default 1. Set it to the scale rule's maximum wherever the API can
     * run more than one replica (prod). A whole number from 1 to 100; any other value stops the API at start.
     */
    API_MAX_REPLICAS: z.preprocess(
      blankToUndefined,
      z.coerce.number().int().min(1).max(100).default(1),
    ),
  })
  .superRefine((env, ctx) => {
    // A one-file viewer token choice spends one exchange per model version, counted per replica: above
    // MAX_REPLICAS_WITHOUT_SHARED_COUNT replicas the replicas together could pass the API's share (Q780).
    if (
      env.AUTODESK_VIEWER_TOKEN_CHOICE !== undefined &&
      ONE_FILE_VIEWER_TOKEN_CHOICES.includes(env.AUTODESK_VIEWER_TOKEN_CHOICE) &&
      env.API_MAX_REPLICAS > MAX_REPLICAS_WITHOUT_SHARED_COUNT
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['API_MAX_REPLICAS'],
        message: `a one-file AUTODESK_VIEWER_TOKEN_CHOICE allows at most ${MAX_REPLICAS_WITHOUT_SHARED_COUNT} API replicas: more need a token exchange count the replicas share, which is not built (Q780). Lower API_MAX_REPLICAS or use service_account_viewables`,
      });
    }
    const cors = parseOrigins(env.CORS_ALLOWED_ORIGINS ?? '', env.APP_ENV);
    for (const message of cors.problems) {
      ctx.addIssue({ code: 'custom', path: ['CORS_ALLOWED_ORIGINS'], message });
    }
    // Required in dev and prod (Ahmed, 2026-10-22; docs/08 section 6): an unset value would silently
    // allow no browser origin, and the web app would fail in a way that looks like an API outage.
    if (env.APP_ENV !== 'local' && cors.origins.length === 0 && cors.problems.length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['CORS_ALLOWED_ORIGINS'],
        message:
          'required when APP_ENV is dev or prod: the exact https origin(s) of the web app, comma-separated (docs/08 section 6)',
      });
    }
    if (env.APPLICATIONINSIGHTS_CONNECTION_STRING !== undefined) {
      const parsed = parseConnectionString(env.APPLICATIONINSIGHTS_CONNECTION_STRING);
      if ('problem' in parsed) {
        ctx.addIssue({
          code: 'custom',
          path: ['APPLICATIONINSIGHTS_CONNECTION_STRING'],
          message: parsed.problem,
        });
      }
      // In Azure the resource accepts Entra tokens only: without the identity every record would be refused,
      // silently. Locally a developer's own resource may still take the key alone.
      if (env.APP_ENV !== 'local' && env.AZURE_CLIENT_ID === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['AZURE_CLIENT_ID'],
          message:
            'required when APPLICATIONINSIGHTS_CONNECTION_STRING is set and APP_ENV is dev or prod: the client id of the app identity that signs the telemetry in',
        });
      }
    }
    const proxy = parseTrustProxy(env.TRUST_PROXY);
    if (proxy.problem)
      ctx.addIssue({ code: 'custom', path: ['TRUST_PROXY'], message: proxy.problem });
    // Behind Azure ingress, an unset TRUST_PROXY makes every user share the ingress address, so a
    // flood of junk tokens would trip the per-address limit for everybody (Q46). Setting it to
    // "false" is an explicit decision and still allowed.
    if (env.APP_ENV !== 'local' && env.TRUST_PROXY === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['TRUST_PROXY'],
        message:
          'required when APP_ENV is dev or prod: set it to 1 (Azure Container Apps ingress; 2 if Front Door or App Gateway is added), to proxy CIDRs, or to "false" to decide explicitly that no proxy is trusted (Q46)',
      });
    }
    // The API holds a LISTEN connection for access-cache invalidation. Through a pooler in transaction
    // mode (Azure's built-in PgBouncer, port 6432) LISTEN is silently deaf, so refuse to start.
    try {
      assertDirectConnection(env.DATABASE_URL, 'DATABASE_URL');
      // TLS outside local (never prints the URL).
      requireTlsUnlessLocal(env.DATABASE_URL, 'DATABASE_URL', env.APP_ENV);
    } catch (error) {
      ctx.addIssue({
        code: 'custom',
        path: ['DATABASE_URL'],
        message:
          error instanceof DatabaseConfigError
            ? error.message
            : 'is not a valid URL (value not shown)',
      });
    }
    // Signing in with an Entra token: the URL names the role of the managed identity and holds no password.
    const databaseAuth = databaseAuthFromEnv(env);
    if ('problem' in databaseAuth) {
      ctx.addIssue({ code: 'custom', path: ['DATABASE_AUTH'], message: databaseAuth.problem });
    } else if (databaseAuth.mode === 'entra') {
      try {
        assertEntraUrl(env.DATABASE_URL, 'DATABASE_URL');
      } catch (error) {
        ctx.addIssue({
          code: 'custom',
          path: ['DATABASE_AUTH'],
          message:
            error instanceof DatabaseConfigError
              ? error.message
              : 'DATABASE_URL is not a valid URL (value not shown)',
        });
      }
    }
    if (env.AUTH_MODE === 'dev' && env.APP_ENV !== 'local') {
      ctx.addIssue({
        code: 'custom',
        path: ['AUTH_MODE'],
        message: 'AUTH_MODE=dev is allowed only when APP_ENV=local (docs/04)',
      });
    }
    // Local sign-in mints its own tokens: it must never be pointed at a shared database (docs/08).
    if (env.AUTH_MODE === 'dev' && !isLocalHost(env.DATABASE_URL)) {
      ctx.addIssue({
        code: 'custom',
        path: ['AUTH_MODE'],
        message: 'AUTH_MODE=dev is allowed only with a database on this machine (localhost)',
      });
    }
    // Outside local the three ids must be real and three different things (docs/08 section 2):
    //  - the fake ids of local sign-in and the nil GUID are not a tenant or an app: with them every
    //    request would end in 503 or 401, so a deploy with placeholders fails here, where it is seen;
    //  - two equal ids mean a value was pasted into the wrong setting (the azp check would then
    //    accept tokens issued to the API registration itself, or nothing at all).
    if (env.APP_ENV !== 'local') {
      const fake = new Set<string>(Object.values(DEV_ENTRA_DEFAULTS).map((v) => v.toLowerCase()));
      fake.add(NIL_GUID);
      const names = ['ENTRA_TENANT_ID', 'ENTRA_API_CLIENT_ID', 'ENTRA_WEB_CLIENT_ID'] as const;
      for (const name of names) {
        if (fake.has(env[name].toLowerCase())) {
          ctx.addIssue({
            code: 'custom',
            path: [name],
            message:
              'is a placeholder id (local sign-in or all zeros); when APP_ENV is dev or prod it must be the real id from the Entra app registration (docs/runbooks/entra-app-registration.md)',
          });
        }
      }
      names.forEach((name, i) => {
        for (const other of names.slice(i + 1)) {
          if (env[name].toLowerCase() === env[other].toLowerCase()) {
            ctx.addIssue({
              code: 'custom',
              path: [other],
              message: `must differ from ${name} when APP_ENV is dev or prod: the tenant, the API registration and the web registration are three different ids`,
            });
          }
        }
      });
    }
    if (
      env.ENTRA_JWKS_URL !== undefined &&
      env.APP_ENV !== 'local' &&
      env.ENTRA_JWKS_URL !== derivedJwksUrl(env.ENTRA_TENANT_ID)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['ENTRA_JWKS_URL'],
        message: 'outside APP_ENV=local it must be unset or the tenant JWKS URL over https',
      });
    }
  });

const NIL_GUID = '00000000-0000-0000-0000-000000000000';

/** The Vite dev server (apps/web, strictPort 5173): the CORS default when APP_ENV=local. */
const LOCAL_WEB_ORIGIN = 'http://localhost:5173';

/** The delegated scope the SPA asks for (docs/08 section 1). */
export const REQUIRED_SCOPE = 'access_as_user';

export interface AppConfig {
  appEnv: 'local' | 'dev' | 'prod';
  /** `LOG_LEVEL`: which lines the process writes. `info` unless set. */
  logLevel: LogLevel;
  auth: {
    /** The nexus-web app id; the token azp must equal it. */
    webClientId: string;
    mode: 'entra' | 'dev';
    tenantId: string;
    /** Entra v2.0 issuer for the tenant. */
    issuer: string;
    /** Accepted `aud` values: the API identifier URI and the API client id (v2 tokens carry the latter). */
    audiences: string[];
    jwksUrl: string;
    requiredScope: string;
  };
  database: {
    /** Contains credentials when the URL has them: never log it. */
    url: string;
    /**
     * How the API signs in to PostgreSQL (DATABASE_AUTH). Unset (tests that build a config by hand): read
     * from the environment by @nexus/db, which is the URL as it is by default.
     */
    auth?: DatabaseAuth;
    poolMax: number;
  };
  http: {
    /** TCP port to listen on (`PORT`, default 3000). */
    port: number;
    /** Exact origins CORS answers for. Empty means no cross-origin browser access. */
    corsOrigins: string[];
    bodyLimitBytes: number;
    /** Brotli or gzip on answers of 1 kB or more (`RESPONSE_COMPRESSION`, default on). */
    compression: boolean;
    /** Fastify trustProxy: how the client address is read from X-Forwarded-For. */
    trustProxy: TrustProxy;
    rateLimit: { userPerMinute: number; ipPerMinute: number };
  };
  /** Undefined: no telemetry, and no telemetry code is loaded. */
  telemetry:
    | {
        /** `InstrumentationKey=<guid>;IngestionEndpoint=<origin>/`, rebuilt from the checked value. Not logged. */
        connectionString: string;
        /** The app's user-assigned identity (AZURE_CLIENT_ID); undefined outside Azure. */
        managedIdentityClientId: string | undefined;
      }
    | undefined;
  explorer: {
    /** The longest a CSV export request may take, read and send (`EXPORT_MAX_SEND_SECONDS`, default 230). */
    exportMaxSendSeconds: number;
  };
  arcgis: {
    /** A credential (referrer-restricted, but still): never log it. Undefined when not configured. */
    apiKey: string | undefined;
    /** When the maps show building shapes (P2-48a), served by GET /v1/config. */
    buildingShapes: { portfolioMinScale: number; portfolioMaxProjects: number };
  };
  autodesk: {
    /**
     * The Autodesk variables of the environment, by name; undefined when not set. The client secret and the private
     * key are hidden (`hideSecretValues`, Q795): they read by name, but JSON, inspect, keys and a spread never show
     * them. Read only by `apps/api/src/modules/bim/autodesk/`.
     */
    env: Readonly<Record<string, string | undefined>>;
    /** AUTODESK_VIEWER_TOKEN_CHOICE, checked at start; undefined means the default choice. */
    viewerTokenChoice: ViewerTokenChoice | undefined;
    /** APP_ENV: outside `local` a model host with no service account is logged at error level (Q711). */
    appEnv: AppConfig['appEnv'];
    /** API_MAX_REPLICAS: this replica's exchange share is the API's share divided by it (Q780). */
    maxReplicas: number;
  };
}

export class ConfigError extends Error {}

/**
 * Fake identifiers for AUTH_MODE=dev with APP_ENV=local, used when the real ENTRA_* values are not
 * set, so a developer needs no Entra tenant. Only dev tokens are checked against them.
 */
export const DEV_ENTRA_DEFAULTS = {
  ENTRA_TENANT_ID: '00000000-0000-4000-8000-0000000000e1',
  ENTRA_API_CLIENT_ID: '00000000-0000-4000-8000-0000000000e2',
  ENTRA_WEB_CLIENT_ID: '00000000-0000-4000-8000-0000000000e3',
  ENTRA_API_AUDIENCE: 'api://nexus-api',
} as const;

export function loadConfig(rawEnv: NodeJS.ProcessEnv): AppConfig {
  const env: NodeJS.ProcessEnv = { ...rawEnv };
  if (env['AUTH_MODE'] === 'dev' && env['APP_ENV'] === 'local') {
    for (const [name, value] of Object.entries(DEV_ENTRA_DEFAULTS)) {
      if (env[name] === undefined || env[name] === '') env[name] = value;
    }
  }
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join('.') || '(env)'}: ${i.message}`);
    throw new ConfigError(`Invalid environment:\n  ${problems.join('\n  ')}`);
  }
  if (parsed.data.APPLICATIONINSIGHTS_CONNECTION_STRING !== undefined) {
    const problems = telemetryEnvProblems(Object.keys(env));
    if (problems.length > 0) {
      throw new ConfigError(`Invalid environment:\n  ${problems.join('\n  ')}`);
    }
  }
  if (parsed.data.AUTH_MODE === 'dev') {
    const problems = devModeProblems(env);
    if (problems.length > 0) {
      throw new ConfigError(`Invalid environment:\n  ${problems.join('\n  ')}`);
    }
  }
  const e = parsed.data;
  const telemetryString =
    e.APPLICATIONINSIGHTS_CONNECTION_STRING === undefined
      ? undefined
      : parseConnectionString(e.APPLICATIONINSIGHTS_CONNECTION_STRING);
  const databaseAuth = databaseAuthFromEnv(e);
  // Already refused by the schema; this only narrows the type.
  if ('problem' in databaseAuth)
    throw new ConfigError(`Invalid environment:\n  ${databaseAuth.problem}`);
  const tenant = e.ENTRA_TENANT_ID.toLowerCase();
  return {
    appEnv: e.APP_ENV,
    logLevel: e.LOG_LEVEL,
    auth: {
      mode: e.AUTH_MODE,
      webClientId: e.ENTRA_WEB_CLIENT_ID.toLowerCase(),
      tenantId: tenant,
      issuer: `https://login.microsoftonline.com/${tenant}/v2.0`,
      audiences: [...new Set([e.ENTRA_API_AUDIENCE, e.ENTRA_API_CLIENT_ID])],
      jwksUrl: e.ENTRA_JWKS_URL ?? derivedJwksUrl(tenant),
      requiredScope: REQUIRED_SCOPE,
    },
    database: { url: e.DATABASE_URL, auth: databaseAuth, poolMax: e.DATABASE_POOL_MAX },
    http: {
      port: e.PORT,
      corsOrigins:
        e.CORS_ALLOWED_ORIGINS === undefined
          ? e.APP_ENV === 'local'
            ? [LOCAL_WEB_ORIGIN]
            : []
          : parseOrigins(e.CORS_ALLOWED_ORIGINS, e.APP_ENV).origins,
      bodyLimitBytes: e.BODY_LIMIT_BYTES,
      compression: e.RESPONSE_COMPRESSION === 'on',
      trustProxy: parseTrustProxy(e.TRUST_PROXY).value,
      rateLimit: {
        userPerMinute: e.RATE_LIMIT_USER_PER_MINUTE,
        ipPerMinute: e.RATE_LIMIT_IP_PER_MINUTE,
      },
    },
    telemetry:
      telemetryString === undefined || 'problem' in telemetryString
        ? undefined
        : {
            // Rebuilt from the checked parts, never the raw value (parseConnectionString).
            connectionString: telemetryString.connectionString,
            managedIdentityClientId: e.AZURE_CLIENT_ID?.toLowerCase(),
          },
    explorer: { exportMaxSendSeconds: e.EXPORT_MAX_SEND_SECONDS },
    arcgis: {
      apiKey: e.ARCGIS_API_KEY,
      buildingShapes: {
        portfolioMinScale: e.MAP_BUILDING_SHAPES_MIN_SCALE,
        portfolioMaxProjects: e.MAP_BUILDING_SHAPES_MAX_PROJECTS,
      },
    },
    autodesk: {
      // The two secrets read by name but never print in a logged config (Q795, the worker's redactor).
      env: hideSecretValues(
        {
          AUTODESK_CLIENT_ID: e.AUTODESK_CLIENT_ID,
          AUTODESK_CLIENT_SECRET: e.AUTODESK_CLIENT_SECRET,
          AUTODESK_SERVICE_ACCOUNT_ID: e.AUTODESK_SERVICE_ACCOUNT_ID,
          AUTODESK_SERVICE_ACCOUNT_KEY_ID: e.AUTODESK_SERVICE_ACCOUNT_KEY_ID,
          AUTODESK_SERVICE_ACCOUNT_PRIVATE_KEY: e.AUTODESK_SERVICE_ACCOUNT_PRIVATE_KEY,
        },
        AUTODESK_SECRET_NAMES,
      ),
      viewerTokenChoice: e.AUTODESK_VIEWER_TOKEN_CHOICE,
      appEnv: e.APP_ENV,
      maxReplicas: e.API_MAX_REPLICAS,
    },
  };
}

export const APP_CONFIG = Symbol('APP_CONFIG');
