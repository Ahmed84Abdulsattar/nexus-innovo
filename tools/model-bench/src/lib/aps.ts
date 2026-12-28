import { createHash } from 'node:crypto';
import { open, stat } from 'node:fs/promises';

/**
 * ROUTE A, THE ONE-TIME STEP, FOR THE BENCH ONLY: upload an IFC file to Autodesk and ask for one SVF2 conversion.
 *
 * THIS IS THE ONLY CODE OF THE REPOSITORY THAT MAY ASK AUTODESK FOR A WRITE SCOPE OR START A CONVERSION
 * (ADR 0025 decision 2; P2-41a allows a dev-only script). It is a developer tool in `tools/`, it is in no image,
 * and neither the API nor the worker can import it. The product reads what Forma has already converted, through
 * `packages/connectors/autodesk-forma`, which refuses every write scope.
 *
 * The rules it keeps:
 * - The credentials come from the environment (`APS_CLIENT_ID`, `APS_CLIENT_SECRET`) and stay in private fields.
 *   They are in no error, no log line and no file. An answer of Autodesk is never copied into an error: only the
 *   step and the HTTP status are.
 * - A token for the browser has the scope `viewables:read` and nothing else.
 * - One conversion per call of `prepare`. A model that Autodesk has already converted is not converted again.
 *
 * Addresses, from the APS documentation:
 * - token: https://aps.autodesk.com/en/docs/oauth/v2/reference/http/gettoken-POST/
 * - bucket: https://aps.autodesk.com/en/docs/data/v2/reference/http/buckets-POST/
 * - upload: https://aps.autodesk.com/en/docs/data/v2/reference/http/buckets-:bucketKey-objects-:objectKey-signeds3upload-GET/
 * - conversion: https://aps.autodesk.com/en/docs/model-derivative/v2/reference/http/jobs/job-POST/
 * - manifest: https://aps.autodesk.com/en/docs/model-derivative/v2/reference/http/manifest/urn-manifest-GET/
 */

export const APS_ENV = { clientId: 'APS_CLIENT_ID', clientSecret: 'APS_CLIENT_SECRET' } as const;

export const APS_BASE_URL = 'https://developer.api.autodesk.com';

/** The only scope a token for the browser may have. */
export const VIEWER_SCOPE = 'viewables:read';

/** What `prepare` needs: make a bucket, write the file into it, start and read the conversion. */
export const PREPARE_SCOPES = ['bucket:create', 'bucket:read', 'data:read', 'data:write'] as const;

export type ApsRegion = 'US' | 'EMEA';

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

/** Reads the credentials from the environment. Names what is missing, never a value. */
export function readApsCredentials(
  env: Readonly<Record<string, string | undefined>>,
): ApsCredentials {
  const clientId = env[APS_ENV.clientId]?.trim() ?? '';
  const clientSecret = env[APS_ENV.clientSecret]?.trim() ?? '';
  const missing = [
    clientId === '' ? APS_ENV.clientId : null,
    clientSecret === '' ? APS_ENV.clientSecret : null,
  ].filter((name) => name !== null);
  if (missing.length > 0) {
    throw new ApsError(
      'configuration',
      null,
      `Set ${missing.join(' and ')} in the environment of this command (the APS application's values).`,
    );
  }
  return { clientId, clientSecret };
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

export interface ManifestState {
  /** `pending`, `inprogress`, `success`, `failed` or `timeout`, as Autodesk reports it. `missing` for a 404. */
  status: string;
  progress: string;
}

const PART_BYTES = 20 * 1024 * 1024;

export class ApsClient {
  readonly #clientId: string;
  readonly #clientSecret: string;
  readonly #fetch: FetchLike;
  readonly #baseUrl: string;
  #viewerToken: { token: ApsToken; expiresAt: number } | null = null;

  constructor(credentials: ApsCredentials, options: { fetch?: FetchLike; baseUrl?: string } = {}) {
    this.#clientId = credentials.clientId;
    this.#clientSecret = credentials.clientSecret;
    this.#fetch = options.fetch ?? ((url, init) => fetch(url, init));
    this.#baseUrl = options.baseUrl ?? APS_BASE_URL;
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

  /** A two-legged token. The secret travels only in the Authorization header of this one request. */
  async token(scopes: readonly string[]): Promise<ApsToken> {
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
   * before it ends, so opening the page many times does not ask Autodesk many times.
   */
  async viewerToken(now: () => number = Date.now): Promise<ApsToken> {
    const cached = this.#viewerToken;
    if (cached && cached.expiresAt - now() > 5 * 60_000) {
      return {
        access_token: cached.token.access_token,
        expires_in: Math.floor((cached.expiresAt - now()) / 1000),
      };
    }
    const token = await this.token([VIEWER_SCOPE]);
    this.#viewerToken = { token, expiresAt: now() + token.expires_in * 1000 };
    return token;
  }

  /** Makes the bench's transient bucket (Autodesk deletes its files after 24 hours). An existing one is fine. */
  async ensureBucket(token: ApsToken, region: ApsRegion): Promise<void> {
    const response = await this.#send(
      'bucket',
      `${this.#baseUrl}/oss/v2/buckets`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token.access_token}`,
          'content-type': 'application/json',
          'x-ads-region': region,
        },
        body: JSON.stringify({ bucketKey: this.bucketKey, policyKey: 'transient' }),
      },
      [409],
    );
    await response.arrayBuffer();
  }

  /** Uploads a file in parts through signed addresses. Returns the object's id (`urn:adsk.objects:…`). */
  async upload(
    token: ApsToken,
    objectKey: string,
    filePath: string,
    onProgress?: (fraction: number) => void,
  ): Promise<string> {
    const size = (await stat(filePath)).size;
    const parts = Math.max(1, Math.ceil(size / PART_BYTES));
    const object = `${this.#baseUrl}/oss/v2/buckets/${this.bucketKey}/objects/${encodeURIComponent(objectKey)}/signeds3upload`;
    const auth = { authorization: `Bearer ${token.access_token}` };

    const signed = (await this.#json(
      'upload (signed addresses)',
      await this.#send(
        'upload (signed addresses)',
        `${object}?parts=${parts}&firstPart=1&minutesExpiration=60`,
        { headers: auth },
      ),
    )) as { uploadKey?: unknown; urls?: unknown };
    const urls = Array.isArray(signed.urls) ? signed.urls : [];
    if (typeof signed.uploadKey !== 'string' || urls.length !== parts) {
      throw new ApsError(
        'upload (signed addresses)',
        null,
        'Autodesk: the upload answer has an unexpected shape.',
      );
    }

    const handle = await open(filePath, 'r');
    try {
      for (let part = 0; part < parts; part++) {
        const url: unknown = urls[part];
        if (typeof url !== 'string' || !url.startsWith('https://')) {
          throw new ApsError(
            'upload (part)',
            null,
            'Autodesk: a signed address is not an https address.',
          );
        }
        const length = Math.min(PART_BYTES, size - part * PART_BYTES);
        const chunk = Buffer.alloc(length);
        await handle.read(chunk, 0, length, part * PART_BYTES);
        // A signed address carries its own permission: no token goes to the storage host.
        const response = await this.#send('upload (part)', url, { method: 'PUT', body: chunk });
        await response.arrayBuffer();
        onProgress?.((part + 1) / parts);
      }
    } finally {
      await handle.close();
    }

    const done = (await this.#json(
      'upload (complete)',
      await this.#send('upload (complete)', object, {
        method: 'POST',
        headers: { ...auth, 'content-type': 'application/json' },
        body: JSON.stringify({ uploadKey: signed.uploadKey }),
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

  /** Starts ONE conversion to SVF2 with the 3D view. */
  async startConversion(token: ApsToken, urn: string, region: ApsRegion): Promise<void> {
    const response = await this.#send(
      'conversion',
      `${this.#derivativeBase(region)}/designdata/job`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token.access_token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          input: { urn },
          output: {
            destination: { region: region === 'EMEA' ? 'emea' : 'us' },
            formats: [{ type: 'svf2', views: ['3d'] }],
          },
        }),
      },
    );
    await response.arrayBuffer();
  }

  async manifest(token: ApsToken, urn: string, region: ApsRegion): Promise<ManifestState> {
    const response = await this.#send(
      'manifest',
      `${this.#derivativeBase(region)}/designdata/${urn}/manifest`,
      { headers: { authorization: `Bearer ${token.access_token}` } },
      [404],
    );
    if (response.status === 404) {
      await response.arrayBuffer();
      return { status: 'missing', progress: '' };
    }
    const answer = (await this.#json('manifest', response)) as {
      status?: unknown;
      progress?: unknown;
    };
    return {
      status: typeof answer.status === 'string' ? answer.status : 'unknown',
      progress: typeof answer.progress === 'string' ? answer.progress : '',
    };
  }

  #derivativeBase(region: ApsRegion): string {
    return `${this.#baseUrl}/modelderivative/v2${region === 'EMEA' ? '/regions/eu' : ''}`;
  }

  async #send(
    step: string,
    url: string,
    init: RequestInit,
    alsoAccept: number[] = [],
  ): Promise<Response> {
    let response: Response;
    try {
      response = await this.#fetch(url, init);
    } catch {
      // The cause may quote the address or a header: it is not passed on.
      throw new ApsError(step, null, `Autodesk: ${step} failed: the request could not be sent.`);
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
  /** True when Autodesk had already converted this exact file: nothing was uploaded and no job was started. */
  reused: boolean;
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

/**
 * The whole one-time step of route A: token, bucket, upload, one conversion, poll until it is done.
 * The object's name carries the file's hash, so the same file is found again and is not converted twice.
 */
export async function prepareModel(
  client: ApsClient,
  options: PrepareOptions,
): Promise<PrepareResult> {
  const { region, onStep } = options;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const pollMs = options.pollMs ?? 5000;
  const timeoutMs = options.timeoutMs ?? 45 * 60_000;

  const digest = await sha256OfFile(options.filePath);
  const objectKey = `${options.modelId}-${digest.slice(0, 16)}.ifc`;
  const urn = toUrn(`urn:adsk.objects:os.object:${client.bucketKey}/${objectKey}`);

  onStep?.('token');
  const token = await client.token(PREPARE_SCOPES);

  const before = await client.manifest(token, urn, region);
  if (before.status === 'success') {
    onStep?.('Autodesk has already converted this file: nothing to do');
    return { urn, region, format: 'svf2', reused: true, uploadMs: 0, conversionMs: 0 };
  }

  let uploadMs = 0;
  const started = Date.now();
  if (before.status !== 'pending' && before.status !== 'inprogress') {
    onStep?.('bucket');
    await client.ensureBucket(token, region);
    onStep?.('upload');
    const uploadStart = Date.now();
    const objectId = await client.upload(token, objectKey, options.filePath, (fraction) =>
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
    onStep?.('conversion started (one SVF2 job)');
    await client.startConversion(token, urn, region);
  }

  const conversionStart = Date.now();
  for (;;) {
    await sleep(pollMs);
    const state = await client.manifest(token, urn, region);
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
  return {
    urn,
    region,
    format: 'svf2',
    reused: false,
    uploadMs,
    conversionMs: Date.now() - conversionStart,
  };
}
