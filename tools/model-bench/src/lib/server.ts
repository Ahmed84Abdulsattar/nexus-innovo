import { createReadStream, existsSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createSecureServer, type Http2SecureServer, type ServerHttp2Session } from 'node:http2';
import type { Socket } from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { brotliCompress, constants as zlib, gzip } from 'node:zlib';
import { ApsError, type ApsClient } from './aps.js';
import { listModels, readApsEntry } from './catalogue.js';
import { createLocalCertificate } from './cert.js';
import { isModelId, MODELS_OUT_DIR, WEB_DIST_DIR } from './paths.js';

/**
 * THE BENCH'S OWN SERVER. It serves the built page, the converted models and, for route A, a viewer token.
 *
 * - It listens on 127.0.0.1 only and answers only requests whose Host is `localhost` or `127.0.0.1`: the token
 *   route must not be reachable from another machine or through another site's page.
 * - It speaks HTTPS, with HTTP/2 where the browser asks for it, as Autodesk's hosts and any real static host do:
 *   route B pays for TLS and gets one multiplexed connection exactly as route A does. The certificate is made in
 *   memory at start (`cert.ts`), lives as long as the server and is never written anywhere.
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

/** What an extra route of the server may use: the same JSON and file answers as the server's own. */
export interface RouteContext {
  pathname: string;
  url: URL;
  sendJson(status: number, body: unknown): void;
  /** A file of the built page, with more headers (the spike page's content security policy). */
  sendWebFile(relative: string, headers?: Record<string, string>): Promise<void>;
}

/**
 * MORE ROUTES, ONLY FOR THE SPIKE PAGE (P2-41a-PREP, `src/spike/page-server.ts`): asked first, after the Host
 * check. True: answered. Its own POST routes check the method, the origin and the size themselves; every other
 * request still meets the server's GET and HEAD rule. The bake-off's `serve` and `run` pass none.
 */
export interface ExtraRoutes {
  handle(req: IncomingMessage, res: ServerResponse, context: RouteContext): Promise<boolean>;
}

export interface BenchServerOptions {
  port: number;
  webDir?: string;
  modelsDir?: string;
  /** Absent when the APS credentials are not set: route A's token route then answers 503. */
  aps?: ApsClient | null;
  extra?: ExtraRoutes;
}

export interface BenchServer {
  server: Http2SecureServer;
  /** `https://localhost:<port>`. */
  url: string;
  /** The server's own certificate, for a client that should trust it (a test, `curl --cacert`). */
  certPem: string;
  /** For Chromium's `--ignore-certificate-errors-spki-list`: trust this key and no other. */
  spkiSha256: string;
  /**
   * Compresses every text file once, before the first run, so no measured run pays for the compression and
   * the first cold run is like every other.
   */
  prewarm(): Promise<void>;
  close(): Promise<void>;
}

export async function startBenchServer(options: BenchServerOptions): Promise<BenchServer> {
  const webDir = options.webDir ?? WEB_DIST_DIR;
  const modelsDir = options.modelsDir ?? MODELS_OUT_DIR;
  const aps = options.aps ?? null;
  /** Compressed copies, by file, modification time and encoding. Files are few, so this stays small. */
  const compressed = new Map<string, Buffer>();

  let lastFreshToken = 0;

  const sendJson = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': TYPES['.json'], 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  };

  async function compress(file: string, etag: string, encoding: 'br' | 'gzip'): Promise<Buffer> {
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
    return body;
  }

  const etagOf = (info: { size: number; mtimeMs: number }) =>
    `"${info.size.toString(36)}-${Math.round(info.mtimeMs).toString(36)}"`;

  async function prewarm(): Promise<void> {
    const walk = async (dir: string): Promise<string[]> => {
      const found: string[] = [];
      for (const dirent of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
        const full = path.join(dir, dirent.name);
        if (dirent.isDirectory()) found.push(...(await walk(full)));
        else if (COMPRESSIBLE.has(path.extname(dirent.name).toLowerCase())) found.push(full);
      }
      return found;
    };
    const models = (await listModels(modelsDir)).map((model) =>
      path.join(modelsDir, model.id, 'storeys.json'),
    );
    for (const file of [...(await walk(webDir)), ...models.filter((file) => existsSync(file))]) {
      // A browser asks an HTTPS host for Brotli: that is the copy the runs will be sent.
      await compress(file, etagOf(await stat(file)), 'br');
    }
  }

  async function sendFile(
    req: IncomingMessage,
    res: ServerResponse,
    file: string,
    cache: string,
    extraHeaders: Record<string, string> = {},
  ): Promise<void> {
    let info;
    try {
      info = await stat(file);
    } catch {
      return sendJson(res, 404, { error: 'not_found' });
    }
    if (!info.isFile()) return sendJson(res, 404, { error: 'not_found' });
    const extension = path.extname(file).toLowerCase();
    const etag = etagOf(info);
    const headers: Record<string, string> = {
      'content-type': TYPES[extension] ?? 'application/octet-stream',
      'cache-control': cache,
      etag,
      'x-content-type-options': 'nosniff',
      ...extraHeaders,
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
    const body = await compress(file, etag, encoding);
    res.writeHead(200, {
      ...headers,
      'content-encoding': encoding,
      vary: 'Accept-Encoding',
      'content-length': String(body.length),
    });
    res.end(body);
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // HTTP/2 names the host in `:authority`, HTTP/1.1 in `Host`.
    const host = String(req.headers.host ?? req.headers[':authority'] ?? '').replace(/:\d+$/, '');
    if (host !== 'localhost' && host !== '127.0.0.1')
      return sendJson(res, 403, { error: 'forbidden_host' });

    const url = new URL(req.url ?? '/', 'http://localhost');
    let pathname: string;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      return sendJson(res, 400, { error: 'bad_path' });
    }

    if (options.extra) {
      const handled = await options.extra.handle(req, res, {
        pathname,
        url,
        sendJson: (status, body) => sendJson(res, status, body),
        sendWebFile: (relative, headers) => {
          const file = path.resolve(webDir, relative);
          if (!file.startsWith(webDir + path.sep))
            return Promise.resolve(sendJson(res, 404, { error: 'not_found' }));
          return sendFile(req, res, file, 'no-cache', headers);
        },
      });
      if (handled) return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD')
      return sendJson(res, 405, { error: 'method_not_allowed' });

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
        // `?fresh=1`: Autodesk refused the token the page had. A new one is asked for, at most every ten seconds.
        const fresh = url.searchParams.get('fresh') === '1' && Date.now() - lastFreshToken > 10_000;
        if (fresh) lastFreshToken = Date.now();
        return sendJson(res, 200, await aps.viewerToken(Date.now, fresh));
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
    throw new Error('The bench page is not built. Run "pnpm --dir tools/model-bench build" first.');
  }
  const certificate = createLocalCertificate();
  const server = createSecureServer(
    { key: certificate.keyPem, cert: certificate.certPem, allowHTTP1: true },
    (request, response) => {
      // The HTTP/2 request and response of Node behave as the HTTP/1.1 ones for everything used here.
      const req = request as unknown as IncomingMessage;
      const res = response as unknown as ServerResponse;
      handle(req, res).catch(() => {
        if (!res.headersSent) sendJson(res, 500, { error: 'server_error' });
        else res.destroy();
      });
    },
  );
  const sockets = new Set<Socket>();
  const sessions = new Set<ServerHttp2Session>();
  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
  });
  server.on('session', (session) => {
    sessions.add(session);
    session.on('close', () => sessions.delete(session));
    session.on('error', () => session.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, '127.0.0.1', resolve);
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : options.port;
  return {
    server,
    url: `https://localhost:${port}`,
    certPem: certificate.certPem,
    spkiSha256: certificate.spkiSha256,
    prewarm,
    close: () =>
      new Promise<void>((resolve) => {
        for (const session of sessions) session.destroy();
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}
