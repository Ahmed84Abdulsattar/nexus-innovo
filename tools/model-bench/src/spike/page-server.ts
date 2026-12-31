import { timingSafeEqual } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { metresPerUnit } from '../../../../packages/connectors/autodesk-forma/src/shape-transform.js';
import type { ExtraRoutes } from '../lib/server.js';
import { addCspReports } from './shared/checks.js';
import { WORLD_IMAGERY_ATTRIBUTION, WORLD_IMAGERY_HOST } from './shared/geo.js';
import type {
  PageConfig,
  SpikeCsp,
  SpikeMeasure,
  SpikePageResult,
  TokenCheck,
  ViewerKey,
} from './shared/types.js';

/**
 * THE SPIKE PAGE'S ROUTES ON THE BENCH SERVER (P2-41a-PREP), for `spike:page` only:
 *
 * - `GET /spike.html`: the page, with a Report-Only content security policy whose reports name every origin the
 *   viewer needs, by directive (Q438). Report-Only: nothing is blocked, everything is reported.
 * - `GET /api/spike/config`: what the page needs of the measure (the URN, the levels, the sheets, the box, our
 *   outline) and the pinned viewer versions. No secret.
 * - `GET /api/spike/token?run=<nonce>&choice=`: a READ token of the choice of the run, for the viewer, as
 *   `/api/aps/token` gives one: same origin only, with the run's random nonce (in the page's address, so another page
 *   of this machine cannot guess it), never logged. The run's `tokenSeconds` gives the viewer a SHORTER life than
 *   the token has, so its own refresh comes within minutes and its margin can be measured.
 * - `POST /api/spike/results`: the page's results for one viewer; same origin, JSON, 1 MB at most.
 * - `POST /api/spike/csp`: the content security policy reports; 64 KB each at most.
 */

export const VIEWER_VERSIONS: Readonly<Record<ViewerKey, string>> = Object.freeze({
  /** What the product pins (route A of the bake-off, ADR 0025): the newest 7. */
  pinned: '7.*',
  /** The next major, to see what moving to it would change. */
  preview: '8.*',
});

/** The policy of the spike page: everything from anywhere but the page's own origin is reported. */
export const SPIKE_CSP_REPORT_ONLY = "default-src 'self'; report-uri /api/spike/csp";

export type PageTokenChoice = TokenCheck['choice'];

export function pageConfig(
  measure: SpikeMeasure,
  run: {
    viewerKey: ViewerKey;
    viewerVersion?: string;
    tokenChoice: PageTokenChoice;
    tokenSeconds: number | null;
    format?: 'svf' | 'svf2';
  },
): PageConfig {
  const unitM = metresPerUnit(measure.svf.distanceUnit);
  return {
    label: measure.label,
    urn: measure.target.urn,
    region: measure.target.region,
    // SVF first: it is the output the shape reader reads, so S10(a) compares the same file. `--format` overrides.
    format: run.format ?? (measure.manifest.outputTypes.includes('svf') ? 'svf' : 'svf2'),
    viewerKey: run.viewerKey,
    viewerVersion: run.viewerVersion ?? VIEWER_VERSIONS[run.viewerKey],
    tokenChoice: run.tokenChoice,
    tokenSeconds: run.tokenSeconds,
    levels: measure.levelData.levels,
    sheets: measure.sheets,
    ...(measure.svf.boundingBox ? { box: measure.svf.boundingBox } : {}),
    ...(measure.svf.distanceUnit !== undefined ? { distanceUnit: measure.svf.distanceUnit } : {}),
    ...(unitM !== undefined ? { metresPerUnit: unitM } : {}),
    ...(measure.svf.globalOffset ? { fileGlobalOffset: measure.svf.globalOffset } : {}),
    ...(measure.placement.ring ? { ring: measure.placement.ring } : {}),
    ...(measure.svf.positionLL84 ? { positionLL84: measure.svf.positionLL84 } : {}),
    basemap: { host: WORLD_IMAGERY_HOST, attribution: WORLD_IMAGERY_ATTRIBUTION },
  };
}

/** A body of at most `limit` bytes, or null when it is larger (the rest is not read). */
export async function readBody(req: IncomingMessage, limit: number): Promise<Buffer | null> {
  const declared = Number(req.headers['content-length'] ?? '0');
  if (Number.isFinite(declared) && declared > limit) return null;
  const parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > limit) return null;
    parts.push(chunk);
  }
  return Buffer.concat(parts);
}

const sameOrigin = (req: IncomingMessage): boolean => {
  const site = req.headers['sec-fetch-site'];
  return site === undefined || site === 'same-origin';
};

/** Whether a body is the page's results for this label and a viewer key. Light: the page is ours. */
export function isPageResult(body: unknown, label: string): body is SpikePageResult {
  if (typeof body !== 'object' || body === null) return false;
  const r = body as Partial<SpikePageResult>;
  return (
    r.label === label &&
    (r.viewerKey === 'pinned' || r.viewerKey === 'preview') &&
    typeof r.levels === 'object' &&
    typeof r.s10a === 'object' &&
    typeof r.s10b === 'object' &&
    Array.isArray(r.errors)
  );
}

export interface SpikeRoutesOptions {
  measure: SpikeMeasure;
  dir: string;
  /** The run's current viewer and token choice; `set` changes them between the two viewers. */
  run: {
    viewerKey: ViewerKey;
    viewerVersion?: string;
    tokenChoice: PageTokenChoice;
    tokenSeconds: number | null;
    format?: 'svf' | 'svf2';
  };
  /** The run's random nonce: the token route answers only a request that carries it (`?run=`). */
  nonce: string;
  /** A read token of a choice: `null` when the run does not allow it. */
  token(choice: PageTokenChoice): Promise<{ access_token: string; expires_in: number } | null>;
  onResults?(result: SpikePageResult): void;
}

export interface SpikeRoutes extends ExtraRoutes {
  csp(): SpikeCsp;
  set(run: SpikeRoutesOptions['run']): void;
}

export function spikeRoutes(options: SpikeRoutesOptions): SpikeRoutes {
  const label = options.measure.label;
  let run = options.run;
  const byDirective: Record<string, string[]> = {};
  let reports = 0;
  const nonce = Buffer.from(options.nonce, 'utf8');
  if (nonce.length < 16) throw new Error('The run nonce is 16 bytes or more.');
  const nonceOf = (given: string | null): boolean => {
    const bytes = Buffer.from(given ?? '', 'utf8');
    return bytes.length === nonce.length && timingSafeEqual(bytes, nonce);
  };

  const json = (res: ServerResponse, status: number, body: unknown): void => {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    });
    res.end(JSON.stringify(body));
  };

  return {
    csp: () => ({ label, byDirective: structuredClone(byDirective), reports }),
    set(next) {
      run = next;
    },
    async handle(req, res, context) {
      const { pathname, url } = context;
      const method = req.method ?? 'GET';
      if (pathname === '/spike' || pathname === '/spike.html') {
        if (method !== 'GET' && method !== 'HEAD') return false;
        await context.sendWebFile('spike.html', {
          'content-security-policy-report-only': SPIKE_CSP_REPORT_ONLY,
        });
        return true;
      }
      if (!pathname.startsWith('/api/spike/')) return false;
      if (!sameOrigin(req)) {
        json(res, 403, { error: 'forbidden_origin' });
        return true;
      }
      if (pathname === '/api/spike/config' && method === 'GET') {
        json(res, 200, pageConfig(options.measure, run));
        return true;
      }
      if (pathname === '/api/spike/token' && method === 'GET') {
        if (!nonceOf(url.searchParams.get('run'))) {
          json(res, 403, { error: 'not_this_run' });
          return true;
        }
        const choice = url.searchParams.get('choice') ?? run.tokenChoice;
        if (choice !== run.tokenChoice) {
          json(res, 403, { error: 'choice_not_of_this_run' });
          return true;
        }
        try {
          const token = await options.token(run.tokenChoice);
          if (!token) {
            json(res, 503, { error: 'choice_not_available' });
            return true;
          }
          const seconds = run.tokenSeconds;
          json(res, 200, {
            access_token: token.access_token,
            expires_in: seconds !== null ? Math.min(seconds, token.expires_in) : token.expires_in,
          });
        } catch {
          // Never Autodesk's answer, never a credential.
          json(res, 502, { error: 'token_failed' });
        }
        return true;
      }
      if (pathname === '/api/spike/results' && method === 'POST') {
        if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) {
          json(res, 415, { error: 'json_only' });
          return true;
        }
        const body = await readBody(req, 1024 * 1024);
        if (!body) {
          json(res, 413, { error: 'too_large' });
          return true;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(body.toString('utf8'));
        } catch {
          json(res, 400, { error: 'not_json' });
          return true;
        }
        if (!isPageResult(parsed, label)) {
          json(res, 400, { error: 'not_a_result' });
          return true;
        }
        await mkdir(options.dir, { recursive: true });
        await writeFile(
          path.join(options.dir, `${label}.page-${parsed.viewerKey}.json`),
          `${JSON.stringify(parsed, null, 2)}\n`,
        );
        options.onResults?.(parsed);
        json(res, 200, { saved: true });
        return true;
      }
      if (pathname === '/api/spike/csp' && method === 'POST') {
        const body = await readBody(req, 64 * 1024);
        if (body) {
          try {
            const parsed: unknown = JSON.parse(body.toString('utf8'));
            reports += addCspReports(byDirective, Array.isArray(parsed) ? parsed : [parsed]);
          } catch {
            // Not a report: ignored.
          }
        }
        res.writeHead(204, { 'cache-control': 'no-store' });
        res.end();
        return true;
      }
      json(res, 404, { error: 'not_found' });
      return true;
    },
  };
}
