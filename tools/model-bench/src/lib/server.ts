import { createReadStream, existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';
import { brotliCompress, constants as zlib, gzip } from 'node:zlib';
import { ApsError, type ApsClient } from './aps.js';
import { listModels, readApsEntry } from './catalogue.js';
import { isModelId, MODELS_OUT_DIR, WEB_DIST_DIR } from './paths.js';

/**
 * THE BENCH'S OWN SERVER. It serves the built page, the converted models and, for route A, a viewer token.
 *
 * - It listens on 127.0.0.1 only and answers only requests whose Host is `localhost` or `127.0.0.1`: the token
 *   route must not be reachable from another machine or through another site's page.
 * - It behaves like a static host of a deployed page would, so route B is measured fairly: text files are
 *   compressed (Brotli or gzip), files with a hash or a version in their address are cached for good, and the page
 *   itself is always revalidated. A Fragments file is already compressed by the importer and is sent as it is.
 * - The token route gives `viewables:read` tokens only, and only when the APS credentials are in the environment.
 */

const TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.frag': 'application/octet-stream',
  '.svg': 'image/svg+xml',
  '.map': 'application/json; charset=utf-8',
};
const COMPRESSIBLE = new Set(['.html', '.js', '.mjs', '.css', '.json', '.wasm', '.svg', '.map']);
const MODEL_FILES = new Set(['model.frag', 'storeys.json']);
const FOREVER = 'public, max-age=31536000, immutable';

const brotli = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

export interface BenchServerOptions {
  port: number;
  webDir?: string;
  modelsDir?: string;
  /** Absent when the APS credentials are not set: route A's token route then answers 503. */
  aps?: ApsClient | null;
}

export interface BenchServer {
  server: Server;
  url: string;
  close(): Promise<void>;
}

export async function startBenchServer(options: BenchServerOptions): Promise<BenchServer> {
  const webDir = options.webDir ?? WEB_DIST_DIR;
  const modelsDir = options.modelsDir ?? MODELS_OUT_DIR;
  const aps = options.aps ?? null;
  /** Compressed copies, by file, modification time and encoding. Files are few, so this stays small. */
  const compressed = new Map<string, Buffer>();

  const sendJson = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': TYPES['.json'], 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  };

  async function sendFile(
    req: IncomingMessage,
    res: ServerResponse,
    file: string,
    cache: string,
  ): Promise<void> {
    let info;
    try {
      info = await stat(file);
    } catch {
      return sendJson(res, 404, { error: 'not_found' });
    }
    if (!info.isFile()) return sendJson(res, 404, { error: 'not_found' });
    const extension = path.extname(file).toLowerCase();
    const etag = `"${info.size.toString(36)}-${Math.round(info.mtimeMs).toString(36)}"`;
    const headers: Record<string, string> = {
      'content-type': TYPES[extension] ?? 'application/octet-stream',
      'cache-control': cache,
      etag,
      'x-content-type-options': 'nosniff',
    };
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
    const accepts = String(req.headers['accept-encoding'] ?? '');
    const encoding = !COMPRESSIBLE.has(extension)
      ? null
      : /\bbr\b/.test(accepts)
        ? 'br'
        : /\bgzip\b/.test(accepts)
          ? 'gzip'
          : null;
    if (encoding === null) {
      res.writeHead(200, { ...headers, 'content-length': String(info.size) });
      createReadStream(file).pipe(res);
      return;
    }
    const key = `${file}|${etag}|${encoding}`;
    let body = compressed.get(key);
    if (!body) {
      const raw = await readFile(file);
      body =
        encoding === 'br'
          ? await brotli(raw, {
              params: { [zlib.BROTLI_PARAM_QUALITY]: 9, [zlib.BROTLI_PARAM_SIZE_HINT]: raw.length },
            })
          : await gzipAsync(raw, { level: 9 });
      compressed.set(key, body);
    }
    res.writeHead(200, {
      ...headers,
      'content-encoding': encoding,
      vary: 'Accept-Encoding',
      'content-length': String(body.length),
    });
    res.end(body);
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const host = String(req.headers.host ?? '').replace(/:\d+$/, '');
    if (host !== 'localhost' && host !== '127.0.0.1')
      return sendJson(res, 403, { error: 'forbidden_host' });
    if (req.method !== 'GET' && req.method !== 'HEAD')
      return sendJson(res, 405, { error: 'method_not_allowed' });

    const url = new URL(req.url ?? '/', 'http://localhost');
    let pathname: string;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      return sendJson(res, 400, { error: 'bad_path' });
    }

    if (pathname === '/api/models') return sendJson(res, 200, await listModels(modelsDir));

    const apsOfModel = /^\/api\/models\/([^/]+)\/aps$/.exec(pathname);
    if (apsOfModel) {
      const entry = await readApsEntry(apsOfModel[1] ?? '', modelsDir);
      return entry ? sendJson(res, 200, entry) : sendJson(res, 404, { error: 'no_urn' });
    }

    if (pathname === '/api/aps/token') {
      // Only this page may read the token: a request that another site's page started is refused.
      const site = req.headers['sec-fetch-site'];
      if (site !== undefined && site !== 'same-origin')
        return sendJson(res, 403, { error: 'forbidden_origin' });
      if (!aps) return sendJson(res, 503, { error: 'aps_not_configured' });
      try {
        return sendJson(res, 200, await aps.viewerToken());
      } catch (error) {
        // Only the step and the status: never Autodesk's answer, never a credential.
        const status = error instanceof ApsError ? error.status : null;
        return sendJson(res, 502, { error: 'aps_token_failed', status });
      }
    }

    const modelFile = /^\/models\/([^/]+)\/([^/]+)$/.exec(pathname);
    if (modelFile) {
      const [, id = '', name = ''] = modelFile;
      if (!isModelId(id) || !MODEL_FILES.has(name))
        return sendJson(res, 404, { error: 'not_found' });
      // An address with `?v=` names one conversion, so it can be cached for good.
      return sendFile(
        req,
        res,
        path.join(modelsDir, id, name),
        url.searchParams.has('v') ? FOREVER : 'no-cache',
      );
    }

    const relative = pathname === '/' ? 'index.html' : pathname.slice(1);
    const file = path.resolve(webDir, relative);
    if (file !== webDir && !file.startsWith(webDir + path.sep))
      return sendJson(res, 404, { error: 'not_found' });
    return sendFile(req, res, file, relative.startsWith('assets/') ? FOREVER : 'no-cache');
  }

  if (!existsSync(path.join(webDir, 'index.html'))) {
    throw new Error(
      'The bench page is not built. Run "pnpm --filter @nexus/model-bench build" first.',
    );
  }
  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) sendJson(res, 500, { error: 'server_error' });
      else res.destroy();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, '127.0.0.1', resolve);
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : options.port;
  return {
    server,
    url: `http://localhost:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
