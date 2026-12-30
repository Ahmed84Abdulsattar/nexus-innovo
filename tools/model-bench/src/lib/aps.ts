import { createHash } from 'node:crypto';
import { open, stat } from 'node:fs/promises';

/**
 * ROUTE A, THE ONE-TIME STEP, FOR THE BENCH ONLY: upload an IFC file to Autodesk and ask for one SVF2 conversion.
 * Also the RVT to IFC spike (`exportIfc`, Q558): one IFC derivative of a Revit file Autodesk already holds.
 * Also the upload of the spike P2-41a, only if needed (`startModelTranslation`, `spike:prepare`): a Revit file put
 * into a bucket of the application and translated once (Q431). The spike's main route reads a model that is already
 * in a bucket (or in Forma) and writes nothing (`src/spike/`).
 *
 * THIS IS THE ONLY CODE OF THE REPOSITORY THAT MAY ASK AUTODESK FOR A WRITE SCOPE OR START A CONVERSION
 * (ADR 0025 decision 2; P2-41a allows a dev-only script). It is a developer tool in `tools/`, it is in no image,
 * and neither the API nor the worker can import it. The product reads what Forma has already converted, through
 * `packages/connectors/autodesk-forma`, which refuses every write scope.
 *
 * The rules it keeps:
 * - The credentials come from the environment and stay in private fields: the application's own names first
 *   (`AUTODESK_CLIENT_ID`, `AUTODESK_CLIENT_SECRET`, the names the worker and the API read, so the keys are set
 *   once: Q775, Q820), else the bench's older names (`APS_CLIENT_ID`, `APS_CLIENT_SECRET`, for an application of
 *   the bench's own). The two pairs are never mixed. They are read ONCE (`takeBenchSecrets`, `takeApsCredentials`),
 *   and every `APS_*` and `AUTODESK_*` variable is deleted from the process's environment at that moment, so no
 *   child process (the browser of a run) inherits them. This file never reads the service account: only the spike
 *   does, through the connector's own sign-in client, which refuses every scope that is not a read scope.
 *   They are in no error, no log line and no file. An answer of Autodesk is never copied into an error: only the
 *   step and the HTTP status are.
 * - A token for the browser has the scope `viewables:read` and nothing else.
 * - One conversion per call of `prepare`. A model that Autodesk has already converted is not converted again.
 *   A conversion that failed is asked for again with `x-ads-force`; an IFC export is never forced (it would
 *   delete the model's other derivatives).
 * - The IFC loader is always named (`conversionMethod`), never left to Autodesk's default.
 * - Every call has a time limit. A token that Autodesk no longer accepts (401) is asked for once more.
 * - A large file is uploaded in parts, with signed addresses asked for 25 at a time.
 * - A derivative is downloaded with the signed cookies only: the token is not sent to the download host, and the
 *   download host must be Autodesk's CDN (`SIGNED_DOWNLOAD_HOSTS`), over https on the default port.
 *
 * Addresses, from the APS documentation:
 * - token: https://aps.autodesk.com/en/docs/oauth/v2/reference/http/gettoken-POST/
 * - bucket: https://aps.autodesk.com/en/docs/data/v2/reference/http/buckets-POST/
 * - upload: https://aps.autodesk.com/en/docs/data/v2/reference/http/buckets-:bucketKey-objects-:objectKey-signeds3upload-GET/
 * - conversion: https://aps.autodesk.com/en/docs/model-derivative/v2/reference/http/jobs/job-POST/
 * - manifest: https://aps.autodesk.com/en/docs/model-derivative/v2/reference/http/manifest/urn-manifest-GET/
 * - download: https://aps.autodesk.com/en/docs/model-derivative/v2/reference/http/manifest/urn-manifest-derivativeUrn-signedcookies-GET/
 */

/** The bench's own names (an APS application made for the bench). The fallback since Q820. */
export const APS_ENV = { clientId: 'APS_CLIENT_ID', clientSecret: 'APS_CLIENT_SECRET' } as const;

/**
 * The application's names, the same as the worker's and the API's (the connector's sign-in reads the same), so the keys are
 * set once (Q775, Q820). Read first. Only these two are read here; the service account's three are read by the
 * connector's sign-in client in the spike, never by this file.
 */
export const APP_ENV = {
  clientId: 'AUTODESK_CLIENT_ID',
  clientSecret: 'AUTODESK_CLIENT_SECRET',
} as const;

/** Every variable of these prefixes is taken out of the bench's environment once it is read. */
const SECRET_PREFIXES = ['APS_', 'AUTODESK_'] as const;
const isSecretName = (name: string): boolean =>
  SECRET_PREFIXES.some((prefix) => name.toUpperCase().startsWith(prefix));

export const APS_BASE_URL = 'https://developer.api.autodesk.com';

/** The only scope a token for the browser may have. */
export const VIEWER_SCOPE = 'viewables:read';

/** What `prepare` needs: make a bucket, write the file into it, start and read the conversion. */
export const PREPARE_SCOPES = ['bucket:create', 'bucket:read', 'data:read', 'data:write'] as const;

/**
 * The scopes a READ of the spike may have (every two-legged token of `src/spike/tokens.ts`): the buckets and their
 * objects, data, viewables, and the one-file form `data:read:<urn>` (ADR 0025 decision 7). Nothing that writes.
 */
export const SPIKE_READ_SCOPE =
  /^(bucket:read|data:read|viewables:read|data:read:urn:[A-Za-z0-9._:\-/?=%+]{1,512})$/;

/** What `exportIfc` needs: start one more derivative of a model that exists, and read it. */
export const EXPORT_SCOPES = ['data:read', 'data:write'] as const;

export type ApsRegion = 'US' | 'EMEA';

/**
 * The hosts a signed-cookie download may go to (P2-SEC item 9): Autodesk's derivative CDN, the host the signed
 * cookies are set for (`Domain=cdn.derivative.autodesk.com` in the answer of `signedcookies`). Every example of
 * the APS documentation uses it, for both regions; whether an EMEA model is served from another host is not
 * written down, so a real EMEA run that is refused here adds its host to this list (Q800).
 */
export const SIGNED_DOWNLOAD_HOSTS: readonly string[] = ['cdn.derivative.autodesk.com'];

/**
 * True when `address` is one the signed cookies may be sent to: https, a host of `SIGNED_DOWNLOAD_HOSTS` written
 * exactly (no IP address, no other host that merely ends the same), the default port, and no user name or
 * password in it. Exported for its test.
 */
export function isSignedDownloadAddress(address: string): boolean {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return false;
  }
  return (
    url.protocol === 'https:' &&
    url.port === '' &&
    url.username === '' &&
    url.password === '' &&
    SIGNED_DOWNLOAD_HOSTS.includes(url.hostname)
  );
}

/**
 * Which IFC loader Autodesk uses for an SVF2 conversion (`advanced.conversionMethod` of the job). Autodesk's
 * default is `legacy` (the Navisworks loader) and it recommends `v4`. The loaders give different trees, names
 * and geometry, so the bench never leaves it to the default: it sets one and writes it into the result.
 */
export const CONVERSION_METHODS = ['legacy', 'modern', 'v3', 'v4'] as const;
export type ConversionMethod = (typeof CONVERSION_METHODS)[number];
export const DEFAULT_CONVERSION_METHOD: ConversionMethod = 'v4';

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface ApsToken {
  access_token: string;
  expires_in: number;
}

export interface ApsCredentials {
  clientId: string;
  clientSecret: string;
}

export class ApsError extends Error {
  constructor(
    readonly step: string,
    readonly status: number | null,
    message?: string,
  ) {
    super(message ?? `Autodesk: ${step} failed${status === null ? '' : ` with HTTP ${status}`}.`);
    this.name = 'ApsError';
  }
}

/** Which pair of names the credentials come from: the application's, the bench's, or none. Names only. */
export function credentialNames(
  env: Readonly<Record<string, string | undefined>>,
): 'AUTODESK_*' | 'APS_*' | null {
  const set = (name: string) => (env[name]?.trim() ?? '') !== '';
  if (set(APP_ENV.clientId) || set(APP_ENV.clientSecret)) return 'AUTODESK_*';
  if (set(APS_ENV.clientId) || set(APS_ENV.clientSecret)) return 'APS_*';
  return null;
}

/**
 * Reads the credentials from the environment: the application's pair (`AUTODESK_CLIENT_ID`,
 * `AUTODESK_CLIENT_SECRET`) when either of it is set, otherwise the bench's (`APS_CLIENT_ID`, `APS_CLIENT_SECRET`).
 * A half pair is an error; the two pairs are never mixed. Names what is missing, never a value.
 */
export function readApsCredentials(
  env: Readonly<Record<string, string | undefined>>,
): ApsCredentials {
  const names = credentialNames(env) === 'AUTODESK_*' ? APP_ENV : APS_ENV;
  const clientId = env[names.clientId]?.trim() ?? '';
  const clientSecret = env[names.clientSecret]?.trim() ?? '';
  const missing = [
    clientId === '' ? names.clientId : null,
    clientSecret === '' ? names.clientSecret : null,
  ].filter((name) => name !== null);
  if (missing.length === 2) {
    throw new ApsError(
      'configuration',
      null,
      `Set ${APP_ENV.clientId} and ${APP_ENV.clientSecret} (the application's names, as for the worker), or ` +
        `${APS_ENV.clientId} and ${APS_ENV.clientSecret} (an application of the bench's own), in the environment ` +
        'of this command.',
    );
  }
  if (missing.length > 0) {
    throw new ApsError(
      'configuration',
      null,
      `Set ${missing.join(' and ')} in the environment of this command too (the APS application's values; ` +
        'the two pairs of names are never mixed).',
    );
  }
  return { clientId, clientSecret };
}

/** What the bench reads of the environment, once. */
export interface BenchSecrets {
  /** The two-legged credentials, or null with the reason in `apsProblem` (names only). */
  aps: ApsCredentials | null;
  apsProblem: string | null;
  /** Which names they came from. */
  apsNames: 'AUTODESK_*' | 'APS_*' | null;
  /**
   * A copy of the `AUTODESK_*` variables that are set, for the connector's sign-in client in the spike (the service
   * account, Forma only). Null when none is set. Never printed, never written, never handed to a child process.
   */
  autodeskEnv: Record<string, string> | null;
}

/** Deletes every `APS_*` and `AUTODESK_*` variable from `env`. */
function dropSecrets(env: Record<string, string | undefined>): void {
  for (const name of Object.keys(env)) {
    if (isSecretName(name)) delete env[name];
  }
}

/**
 * READS THE ENVIRONMENT ONCE AND TAKES THE SECRETS OUT OF IT. Every `APS_*` and `AUTODESK_*` variable is deleted
 * from `env` (the process's own, by default), whatever was found. After this call the values are in the returned
 * object only: a child process (the browser, a build tool) cannot inherit them, and a dump of the environment
 * cannot show them.
 */
export function takeBenchSecrets(
  env: Record<string, string | undefined> = process.env,
): BenchSecrets {
  try {
    const apsNames = credentialNames(env);
    let aps: ApsCredentials | null = null;
    let apsProblem: string | null = null;
    try {
      aps = readApsCredentials(env);
    } catch (error) {
      apsProblem = error instanceof Error ? error.message : 'the credentials could not be read';
    }
    const autodesk: Record<string, string> = {};
    for (const [name, value] of Object.entries(env)) {
      if (name.startsWith(SECRET_PREFIXES[1]) && value !== undefined && value.trim() !== '') {
        autodesk[name] = value;
      }
    }
    return {
      aps,
      apsProblem,
      apsNames,
      autodeskEnv: Object.keys(autodesk).length > 0 ? autodesk : null,
    };
  } finally {
    dropSecrets(env);
  }
}

/**
 * READS THE CREDENTIALS ONCE AND TAKES THEM OUT OF THE ENVIRONMENT. Every `APS_*` and `AUTODESK_*` variable is
 * deleted from `env` (the process's own, by default), whether or not the pair was complete. After this call the
 * secret is in the returned object only. Every command of the bench calls this (or `takeBenchSecrets`) first and
 * never reads the environment for them again.
 */
export function takeApsCredentials(
  env: Record<string, string | undefined> = process.env,
): ApsCredentials {
  try {
    return readApsCredentials(env);
  } finally {
    dropSecrets(env);
  }
}

/**
 * THE CREDENTIALS OF A COMMAND THAT WRITES (`aps:prepare`, `aps:ifc-export`, `spike:prepare`): the bench's own pair
 * (`APS_*`) ONLY. The product's application (`APP_ENV`) is read by the bench for READS (the spike: Innovo's buckets
 * and Forma) and never gets a write scope: "the product's application must never have done either" (the README),
 * and Nexus itself never gets `data:write` (ADR 0025). Deletes every `APS_*` and `AUTODESK_*` variable either way.
 */
export function takeWriteCredentials(
  env: Record<string, string | undefined> = process.env,
): ApsCredentials {
  try {
    if (credentialNames(env) === 'AUTODESK_*') {
      throw new ApsError(
        'configuration',
        null,
        `This command uploads or converts, so it takes ${APS_ENV.clientId} and ${APS_ENV.clientSecret} (an ` +
          `application of the bench's own) only. ${APP_ENV.clientId} is the product's application: it only reads.`,
      );
    }
    return readApsCredentials(env);
  } finally {
    dropSecrets(env);
  }
}

/** The same without an error: `null` when the pair is not complete. The variables are deleted either way. */
export function takeApsClient(
  env: Record<string, string | undefined> = process.env,
): ApsClient | null {
  // The product's application only reads (`takeWriteCredentials`): its client is a read-only one.
  const readOnly = credentialNames(env) === 'AUTODESK_*';
  try {
    return new ApsClient(takeApsCredentials(env), { readOnly });
  } catch {
    return null;
  }
}

/**
 * An environment for a child process with no `APS_*` and no `AUTODESK_*` variable in it. The browser of a run is
 * started with this, so even a caller that forgot `takeApsCredentials` hands it nothing.
 */
export function withoutApsVariables(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined && !isSecretName(name)) clean[name] = value;
  }
  return clean;
}

/** The URN of an object as the Model Derivative service and the viewer want it: base64url, no padding. */
export function toUrn(objectId: string): string {
  return Buffer.from(objectId, 'utf8').toString('base64url');
}

/**
 * A bucket key is unique across all of Autodesk, so it carries a hash of the application's id (never the id
 * itself, and no name of a company or a project).
 */
export function benchBucketKey(clientId: string): string {
  return `model-bench-${createHash('sha256').update(clientId).digest('hex').slice(0, 16)}`;
}

export interface ManifestDerivative {
  outputType: string;
  status: string;
  progress: string;
  /** The files of this derivative that can be downloaded, by their own URN. */
  files: { urn: string; role: string; mime: string }[];
}

export interface ManifestState {
  /** `pending`, `inprogress`, `success`, `failed` or `timeout`, as Autodesk reports it. `missing` for a 404. */
  status: string;
  progress: string;
  derivatives: ManifestDerivative[];
}

/** Autodesk gives at most this many signed addresses in one answer. */
const URLS_PER_REQUEST = 25;
const DEFAULT_PART_BYTES = 20 * 1024 * 1024;

export interface ApsClientOptions {
  fetch?: FetchLike;
  baseUrl?: string;
  /** Every call to Autodesk's API ends after this long (default one minute). */
  requestTimeoutMs?: number;
  /** One part of an upload, or one download, may take this long (default fifteen minutes). */
  transferTimeoutMs?: number;
  /** The size of one part of an upload (default 20 MB; at least 5 MB at Autodesk, except the last). */
  partBytes?: number;
  /**
   * READ SCOPES ONLY (`SPIKE_READ_SCOPE`): a token with any other scope is refused before it is asked for. The spike
   * makes its clients so, and every client of the product's application (`APP_ENV`) is one.
   */
  readOnly?: boolean;
}

export class ApsClient {
  readonly #clientId: string;
  readonly #clientSecret: string;
  readonly #fetch: FetchLike;
  readonly #baseUrl: string;
  readonly #requestTimeoutMs: number;
  readonly #transferTimeoutMs: number;
  readonly #partBytes: number;
  readonly #readOnly: boolean;
  #viewerToken: { token: ApsToken; expiresAt: number } | null = null;
  /** Tokens for the API calls of this process, by scope list. Never handed out. */
  readonly #apiTokens = new Map<string, ApsToken>();

  constructor(credentials: ApsCredentials, options: ApsClientOptions = {}) {
    this.#clientId = credentials.clientId;
    this.#clientSecret = credentials.clientSecret;
    this.#fetch = options.fetch ?? ((url, init) => fetch(url, init));
    this.#baseUrl = options.baseUrl ?? APS_BASE_URL;
    this.#requestTimeoutMs = options.requestTimeoutMs ?? 60_000;
    this.#transferTimeoutMs = options.transferTimeoutMs ?? 15 * 60_000;
    this.#partBytes = options.partBytes ?? DEFAULT_PART_BYTES;
    this.#readOnly = options.readOnly ?? false;
  }

  /** Nothing of this object is printed by `console.log`, `JSON.stringify` or an inspector. */
  toJSON(): string {
    return '[ApsClient]';
  }

  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return '[ApsClient]';
  }

  get bucketKey(): string {
    return benchBucketKey(this.#clientId);
  }

  /**
   * The bucket of the spike's own uploads (`spike:prepare`), only if one is needed: Innovo's models are in buckets of
   * their own, already translated. `temporary` (Autodesk keeps the files 30 days), so a dev URN lives through the
   * build days; the bake-off's bucket stays `transient`.
   */
  get spikeBucketKey(): string {
    return `${benchBucketKey(this.#clientId)}-spike`;
  }

  /** A two-legged token. The secret travels only in the Authorization header of this one request. */
  async token(scopes: readonly string[]): Promise<ApsToken> {
    if (this.#readOnly && !scopes.every((scope) => SPIKE_READ_SCOPE.test(scope))) {
      throw new ApsError('token', null, 'A read-only client asks for read scopes only.');
    }
    const basic = Buffer.from(`${this.#clientId}:${this.#clientSecret}`).toString('base64');
    const response = await this.#send('token', `${this.#baseUrl}/authentication/v2/token`, {
      method: 'POST',
      headers: {
        authorization: `Basic ${basic}`,
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        scope: scopes.join(' '),
      }).toString(),
    });
    const answer = (await this.#json('token', response)) as Partial<ApsToken>;
    if (typeof answer.access_token !== 'string' || typeof answer.expires_in !== 'number') {
      throw new ApsError(
        'token',
        response.status,
        'Autodesk: the token answer has an unexpected shape.',
      );
    }
    return { access_token: answer.access_token, expires_in: answer.expires_in };
  }

  /**
   * The token the bench page gives to the Autodesk viewer: `viewables:read` only. It is reused until five minutes
   * before it ends, so opening the page many times does not ask Autodesk many times. `fresh` drops the kept one
   * first: the page asks for that when Autodesk refused the token it had.
   */
  async viewerToken(now: () => number = Date.now, fresh = false): Promise<ApsToken> {
    const cached = fresh ? null : this.#viewerToken;
    if (cached && cached.expiresAt - now() > 5 * 60_000) {
      return {
        access_token: cached.token.access_token,
        expires_in: Math.floor((cached.expiresAt - now()) / 1000),
      };
    }
    this.#viewerToken = null;
    const token = await this.token([VIEWER_SCOPE]);
    this.#viewerToken = { token, expiresAt: now() + token.expires_in * 1000 };
    return token;
  }

  /**
   * Makes the bench's transient bucket (Autodesk deletes its files after 24 hours), or the one named. An existing
   * one is fine.
   */
  async ensureBucket(
    region: ApsRegion,
    bucket: { key: string; policy: 'transient' | 'temporary' } = {
      key: this.bucketKey,
      policy: 'transient',
    },
  ): Promise<void> {
    const response = await this.#api(
      PREPARE_SCOPES,
      'bucket',
      `${this.#baseUrl}/oss/v2/buckets`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-ads-region': region },
        body: JSON.stringify({ bucketKey: bucket.key, policyKey: bucket.policy }),
      },
      [409],
    );
    await response.arrayBuffer();
  }

  /**
   * Uploads a file in parts through signed addresses. Returns the object's id (`urn:adsk.objects:…`).
   *
   * Autodesk signs at most 25 addresses per request, and an address lives one hour at most. So the addresses
   * are asked for 25 parts at a time, just before those parts are sent (`firstPart`, and the `uploadKey` of
   * the first answer on every later request). With 20 MB parts that is every 500 MB of the file.
   */
  async upload(
    objectKey: string,
    filePath: string,
    onProgress?: (fraction: number) => void,
    bucketKey: string = this.bucketKey,
  ): Promise<string> {
    const size = (await stat(filePath)).size;
    const partBytes = this.#partBytes;
    const parts = Math.max(1, Math.ceil(size / partBytes));
    const object = `${this.#baseUrl}/oss/v2/buckets/${bucketKey}/objects/${encodeURIComponent(objectKey)}/signeds3upload`;
    let uploadKey: string | null = null;

    const handle = await open(filePath, 'r');
    try {
      for (let first = 0; first < parts; first += URLS_PER_REQUEST) {
        const count = Math.min(URLS_PER_REQUEST, parts - first);
        const query = new URLSearchParams({
          parts: String(count),
          firstPart: String(first + 1),
          minutesExpiration: '60',
        });
        if (uploadKey !== null) query.set('uploadKey', uploadKey);
        const step = 'upload (signed addresses)';
        const signed = (await this.#json(
          step,
          await this.#api(PREPARE_SCOPES, step, `${object}?${query.toString()}`, {}),
        )) as { uploadKey?: unknown; urls?: unknown };
        const urls = Array.isArray(signed.urls) ? signed.urls : [];
        if (
          typeof signed.uploadKey !== 'string' ||
          urls.length !== count ||
          (uploadKey !== null && signed.uploadKey !== uploadKey)
        ) {
          throw new ApsError(step, null, 'Autodesk: the upload answer has an unexpected shape.');
        }
        uploadKey = signed.uploadKey;

        for (let i = 0; i < count; i++) {
          const part = first + i;
          const url: unknown = urls[i];
          if (typeof url !== 'string' || !url.startsWith('https://')) {
            throw new ApsError(
              'upload (part)',
              null,
              'Autodesk: a signed address is not an https address.',
            );
          }
          const length = Math.min(partBytes, size - part * partBytes);
          const chunk = Buffer.alloc(length);
          await handle.read(chunk, 0, length, part * partBytes);
          // A signed address carries its own permission: no token goes to the storage host.
          const response = await this.#send(
            'upload (part)',
            url,
            { method: 'PUT', body: chunk },
            [],
            this.#transferTimeoutMs,
          );
          await response.arrayBuffer();
          onProgress?.((part + 1) / parts);
        }
      }
    } finally {
      await handle.close();
    }

    const done = (await this.#json(
      'upload (complete)',
      await this.#api(PREPARE_SCOPES, 'upload (complete)', object, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ uploadKey }),
      }),
    )) as { objectId?: unknown };
    if (typeof done.objectId !== 'string') {
      throw new ApsError(
        'upload (complete)',
        null,
        'Autodesk: the upload answer has no object id.',
      );
    }
    return done.objectId;
  }

  /**
   * Starts ONE conversion of an uploaded IFC file to SVF2 with the 3D view, with the IFC loader named.
   * `force` (`x-ads-force: true`) makes Autodesk throw away the manifest it has: needed after a conversion that
   * failed, which Autodesk would otherwise answer with the old failure. Only ever used on the bench's own files.
   */
  async startConversion(
    urn: string,
    region: ApsRegion,
    options: { method: ConversionMethod; force?: boolean },
  ): Promise<void> {
    const response = await this.#api(
      PREPARE_SCOPES,
      'conversion',
      `${this.#derivativeBase(region)}/designdata/job`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(options.force ? { 'x-ads-force': 'true' } : {}),
        },
        body: JSON.stringify({
          input: { urn },
          output: {
            destination: { region: region === 'EMEA' ? 'emea' : 'us' },
            formats: [
              { type: 'svf2', views: ['3d'], advanced: { conversionMethod: options.method } },
            ],
          },
        }),
      },
    );
    await response.arrayBuffer();
  }

  /**
   * THE RVT TO IFC SPIKE (Q558): asks Autodesk for ONE more derivative, an IFC file, of a model it already holds
   * (a Revit file version). It is never forced: forcing would delete the derivatives the model already has,
   * the SVF2 that Forma made among them. `exportSettingName` is one of the IFC export settings saved in the Revit
   * file; without it Autodesk uses its default.
   */
  async startIfcExport(urn: string, region: ApsRegion, exportSettingName?: string): Promise<void> {
    const response = await this.#api(
      EXPORT_SCOPES,
      'IFC export',
      `${this.#derivativeBase(region)}/designdata/job`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          input: { urn },
          output: {
            destination: { region: region === 'EMEA' ? 'emea' : 'us' },
            formats: [
              { type: 'ifc', ...(exportSettingName ? { advanced: { exportSettingName } } : {}) },
            ],
          },
        }),
      },
    );
    await response.arrayBuffer();
  }

  /**
   * THE SPIKE'S UPLOAD ROUTE, ONLY IF NEEDED (P2-41a, Q431): ONE translation of a Revit file in the spike's own bucket
   * to `format`, with the 2D sheets and views and the 3D views. Never on a model of Innovo's: the spike reads those as
   * they are. `force` replaces a translation that failed (only ever on the spike's own file).
   */
  async startModelTranslation(
    urn: string,
    region: ApsRegion,
    options: { format: 'svf' | 'svf2'; force?: boolean },
  ): Promise<void> {
    const response = await this.#api(
      PREPARE_SCOPES,
      'translation',
      `${this.#derivativeBase(region)}/designdata/job`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(options.force ? { 'x-ads-force': 'true' } : {}),
        },
        body: JSON.stringify({
          input: { urn },
          output: {
            destination: { region: region === 'EMEA' ? 'emea' : 'us' },
            formats: [{ type: options.format, views: ['2d', '3d'] }],
          },
        }),
      },
    );
    await response.arrayBuffer();
  }

  async manifest(
    urn: string,
    region: ApsRegion,
    scopes: readonly string[] = PREPARE_SCOPES,
  ): Promise<ManifestState> {
    const response = await this.#api(
      scopes,
      'manifest',
      `${this.#derivativeBase(region)}/designdata/${urn}/manifest`,
      {},
      [404],
    );
    if (response.status === 404) {
      await response.arrayBuffer();
      return { status: 'missing', progress: '', derivatives: [] };
    }
    const answer = (await this.#json('manifest', response)) as {
      status?: unknown;
      progress?: unknown;
      derivatives?: unknown;
    };
    const text = (value: unknown) => (typeof value === 'string' ? value : '');
    const derivatives: ManifestDerivative[] = [];
    for (const one of Array.isArray(answer.derivatives) ? answer.derivatives : []) {
      const entry = one as Record<string, unknown>;
      const files: ManifestDerivative['files'] = [];
      const collect = (children: unknown): void => {
        for (const child of Array.isArray(children) ? children : []) {
          const node = child as Record<string, unknown>;
          if (typeof node['urn'] === 'string') {
            files.push({ urn: node['urn'], role: text(node['role']), mime: text(node['mime']) });
          }
          collect(node['children']);
        }
      };
      collect(entry['children']);
      derivatives.push({
        outputType: text(entry['outputType']),
        status: text(entry['status']) || 'unknown',
        progress: text(entry['progress']),
        files,
      });
    }
    return {
      status: text(answer.status) || 'unknown',
      progress: text(answer.progress),
      derivatives,
    };
  }

  /**
   * Downloads one file of a derivative to `destination`. Autodesk answers with an address at its CDN and three
   * signed cookies; the cookies go to that address and nowhere else, and no token does. Returns the bytes written.
   */
  async downloadDerivative(
    urn: string,
    derivativeUrn: string,
    region: ApsRegion,
    destination: string,
  ): Promise<number> {
    const step = 'download (signed cookies)';
    const response = await this.#api(
      EXPORT_SCOPES,
      step,
      `${this.#derivativeBase(region)}/designdata/${urn}/manifest/${encodeURIComponent(derivativeUrn)}/signedcookies`,
      {},
    );
    const cookies = response.headers
      .getSetCookie()
      .map((cookie) => cookie.split(';')[0] ?? '')
      .filter((pair) => pair.includes('='));
    const answer = (await this.#json(step, response)) as { url?: unknown };
    if (typeof answer.url !== 'string' || !answer.url.startsWith('https://')) {
      throw new ApsError(step, null, 'Autodesk: the download address is not an https address.');
    }
    // The cookies go to Autodesk's CDN and nowhere else. The host is not written into the error: it is part of
    // Autodesk's answer.
    if (!isSignedDownloadAddress(answer.url)) {
      throw new ApsError(
        step,
        null,
        'Autodesk: the download address is not on the Autodesk CDN host.',
      );
    }
    const file = await this.#send(
      'download',
      answer.url,
      { headers: cookies.length > 0 ? { cookie: cookies.join('; ') } : {} },
      [],
      this.#transferTimeoutMs,
    );
    if (!file.body) throw new ApsError('download', file.status, 'Autodesk: the download is empty.');
    const handle = await open(destination, 'w');
    let written = 0;
    try {
      for await (const chunk of file.body as unknown as AsyncIterable<Uint8Array>) {
        await handle.write(chunk);
        written += chunk.byteLength;
      }
    } catch {
      throw new ApsError('download', null, 'Autodesk: the download broke off or took too long.');
    } finally {
      await handle.close();
    }
    return written;
  }

  #derivativeBase(region: ApsRegion): string {
    return `${this.#baseUrl}/modelderivative/v2${region === 'EMEA' ? '/regions/eu' : ''}`;
  }

  /**
   * One call to Autodesk's API with this process's own token for `scopes`. A token lives about an hour and a
   * large conversion is polled for longer: when Autodesk answers 401, a new token is asked for and the call is
   * sent once more. A second 401 is an error.
   */
  async #api(
    scopes: readonly string[],
    step: string,
    url: string,
    init: RequestInit,
    alsoAccept: number[] = [],
  ): Promise<Response> {
    const key = scopes.join(' ');
    for (let attempt = 0; ; attempt++) {
      let token = this.#apiTokens.get(key);
      if (!token) {
        token = await this.token(scopes);
        this.#apiTokens.set(key, token);
      }
      const headers = {
        ...(init.headers as Record<string, string> | undefined),
        authorization: `Bearer ${token.access_token}`,
      };
      const accept = attempt === 0 ? [...alsoAccept, 401] : alsoAccept;
      const response = await this.#send(step, url, { ...init, headers }, accept);
      if (response.status !== 401 || alsoAccept.includes(401)) return response;
      await response.arrayBuffer().catch(() => undefined);
      this.#apiTokens.delete(key);
    }
  }

  async #send(
    step: string,
    url: string,
    init: RequestInit,
    alsoAccept: number[] = [],
    timeoutMs: number = this.#requestTimeoutMs,
  ): Promise<Response> {
    let response: Response;
    try {
      response = await this.#fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    } catch (failure) {
      // The cause may quote the address or a header: it is not passed on.
      const timedOut =
        failure instanceof Error &&
        (failure.name === 'TimeoutError' || failure.name === 'AbortError');
      throw new ApsError(
        step,
        null,
        timedOut
          ? `Autodesk: ${step} got no answer in ${Math.round(timeoutMs / 1000)} s.`
          : `Autodesk: ${step} failed: the request could not be sent.`,
      );
    }
    if (!response.ok && !alsoAccept.includes(response.status)) {
      await response.arrayBuffer().catch(() => undefined);
      throw new ApsError(step, response.status);
    }
    return response;
  }

  async #json(step: string, response: Response): Promise<unknown> {
    try {
      return await response.json();
    } catch {
      throw new ApsError(step, response.status, `Autodesk: the answer of ${step} is not JSON.`);
    }
  }
}

export interface PrepareOptions {
  filePath: string;
  modelId: string;
  region: ApsRegion;
  /** The IFC loader of the conversion. Part of the object's name, so each loader gets its own URN. */
  method?: ConversionMethod;
  /** Milliseconds between two reads of the manifest. */
  pollMs?: number;
  /** Give up after this long. A large model can take many minutes. */
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  onStep?: (message: string) => void;
}

export interface PrepareResult {
  urn: string;
  region: ApsRegion;
  format: 'svf2';
  conversionMethod: ConversionMethod;
  /** True when Autodesk had already converted this exact file: nothing was uploaded and no job was started. */
  reused: boolean;
  /** True when an earlier conversion had failed and this one replaced it (`x-ads-force`). */
  forced: boolean;
  uploadMs: number;
  /** From the start of the job to `success`, as seen by polling. Autodesk's own time, not Nexus's. */
  conversionMs: number;
}

async function sha256OfFile(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  const handle = await open(filePath, 'r');
  try {
    for await (const chunk of handle.createReadStream()) hash.update(chunk as Buffer);
  } finally {
    await handle.close();
  }
  return hash.digest('hex');
}

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * The whole one-time step of route A: token, bucket, upload, one conversion, poll until it is done.
 * The object's name carries the file's hash and the IFC loader, so the same file with the same loader is found
 * again and is not converted twice.
 */
export async function prepareModel(
  client: ApsClient,
  options: PrepareOptions,
): Promise<PrepareResult> {
  const { region, onStep } = options;
  const sleep = options.sleep ?? realSleep;
  const pollMs = options.pollMs ?? 5000;
  const timeoutMs = options.timeoutMs ?? 45 * 60_000;
  const method = options.method ?? DEFAULT_CONVERSION_METHOD;

  const digest = await sha256OfFile(options.filePath);
  const objectKey = `${options.modelId}-${digest.slice(0, 16)}-${method}.ifc`;
  const urn = toUrn(`urn:adsk.objects:os.object:${client.bucketKey}/${objectKey}`);
  const result = { urn, region, format: 'svf2' as const, conversionMethod: method };

  onStep?.('manifest');
  const before = await client.manifest(urn, region);
  if (before.status === 'success') {
    onStep?.('Autodesk has already converted this file: nothing to do');
    return { ...result, reused: true, forced: false, uploadMs: 0, conversionMs: 0 };
  }

  let uploadMs = 0;
  // A manifest that says "failed" stays until it is replaced: the new job must be forced.
  const forced = before.status === 'failed' || before.status === 'timeout';
  const started = Date.now();
  if (before.status !== 'pending' && before.status !== 'inprogress') {
    onStep?.('bucket');
    await client.ensureBucket(region);
    onStep?.('upload');
    const uploadStart = Date.now();
    const objectId = await client.upload(objectKey, options.filePath, (fraction) =>
      onStep?.(`upload ${Math.round(fraction * 100)}%`),
    );
    uploadMs = Date.now() - uploadStart;
    if (toUrn(objectId) !== urn) {
      throw new ApsError(
        'upload (complete)',
        null,
        'Autodesk: the object id is not the one that was asked for.',
      );
    }
    onStep?.(
      `conversion started (one SVF2 job, IFC loader "${method}"${forced ? ', replacing a failed one' : ''})`,
    );
    await client.startConversion(urn, region, { method, force: forced });
  }

  const conversionStart = Date.now();
  for (;;) {
    await sleep(pollMs);
    const state = await client.manifest(urn, region);
    onStep?.(`conversion ${state.status} ${state.progress}`.trim());
    if (state.status === 'success') break;
    if (state.status === 'failed' || state.status === 'timeout') {
      throw new ApsError(
        'conversion',
        null,
        `Autodesk: the conversion ended as "${state.status}".`,
      );
    }
    if (Date.now() - started > timeoutMs) {
      throw new ApsError(
        'conversion',
        null,
        'Autodesk: the conversion did not finish in time. Run the command again later: it will not upload twice.',
      );
    }
  }
  return { ...result, reused: false, forced, uploadMs, conversionMs: Date.now() - conversionStart };
}

export interface IfcExportOptions {
  /** The URN of a model Autodesk already holds: a Revit file version of Forma. Base64url, no `urn:` in front. */
  urn: string;
  region: ApsRegion;
  /** Where the IFC file is written. */
  destination: string;
  exportSettingName?: string;
  pollMs?: number;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  onStep?: (message: string) => void;
}

export interface IfcExportResult {
  /** True when the model already had an IFC derivative: no job was started. */
  reused: boolean;
  /** From the start of the job to the IFC derivative's `success`, as seen by polling. Zero when reused. */
  exportMs: number;
  downloadMs: number;
  ifcBytes: number;
}

/**
 * The RVT to IFC spike, end to end: ask for the IFC derivative (once), wait for it, download it.
 * It is the one-time step route B would need in production for a model that lives in Forma as a Revit file.
 */
export async function exportIfc(
  client: ApsClient,
  options: IfcExportOptions,
): Promise<IfcExportResult> {
  const { urn, region, onStep } = options;
  const sleep = options.sleep ?? realSleep;
  const pollMs = options.pollMs ?? 5000;
  const timeoutMs = options.timeoutMs ?? 60 * 60_000;
  const ifcOf = (state: ManifestState) =>
    state.derivatives.find((derivative) => derivative.outputType === 'ifc');

  onStep?.('manifest');
  let state = await client.manifest(urn, region, EXPORT_SCOPES);
  if (state.status === 'missing') {
    throw new ApsError(
      'manifest',
      404,
      'Autodesk: there is no model with this URN in this region.',
    );
  }
  let ifc = ifcOf(state);
  const reused = ifc?.status === 'success';
  let exportMs = 0;
  if (!reused) {
    const started = Date.now();
    if (!ifc || ifc.status === 'failed' || ifc.status === 'timeout') {
      onStep?.('IFC export started (one job)');
      await client.startIfcExport(urn, region, options.exportSettingName);
    }
    for (;;) {
      await sleep(pollMs);
      state = await client.manifest(urn, region, EXPORT_SCOPES);
      ifc = ifcOf(state);
      onStep?.(`IFC export ${ifc?.status ?? 'not listed yet'} ${ifc?.progress ?? ''}`.trim());
      if (ifc?.status === 'success') break;
      if (ifc?.status === 'failed' || ifc?.status === 'timeout') {
        throw new ApsError(
          'IFC export',
          null,
          `Autodesk: the IFC export ended as "${ifc.status}".`,
        );
      }
      if (Date.now() - started > timeoutMs) {
        throw new ApsError('IFC export', null, 'Autodesk: the IFC export did not finish in time.');
      }
    }
    exportMs = Date.now() - started;
  }
  const file = ifc?.files.find((one) => /\.ifc$/i.test(one.urn) || one.role === 'ifc');
  if (!file) {
    throw new ApsError(
      'IFC export',
      null,
      'Autodesk: the IFC derivative lists no file to download.',
    );
  }
  onStep?.('download');
  const downloadStart = Date.now();
  const ifcBytes = await client.downloadDerivative(urn, file.urn, region, options.destination);
  return { reused, exportMs, downloadMs: Date.now() - downloadStart, ifcBytes };
}
