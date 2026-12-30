import { mkdtemp, readFile, rm } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { measure } from '../../src/spike/measure.js';
import { NetworkLog, defaultChoice, pageToken } from '../../src/spike/page-run.js';
import { SPIKE_CSP_REPORT_ONLY, pageConfig, spikeRoutes } from '../../src/spike/page-server.js';
import { createRecorder } from '../../src/spike/recorder.js';
import {
  measureMarkdown,
  pageFindings,
  reportMarkdown,
  sVerdicts,
} from '../../src/spike/report.js';
import type { SpikeMeasure, SpikePageResult } from '../../src/spike/shared/types.js';
import { spikeAccess } from '../../src/spike/tokens.js';
import { BUCKET, OBJECT_ID, OTHER_ID, SYNTHETIC_SECRETS, spikeFake, urnOf } from './fake-spike.js';

async function syntheticMeasure(): Promise<SpikeMeasure> {
  const fake = spikeFake();
  const recorder = createRecorder(fake.fetch);
  return measure(
    {
      label: 'synthetic',
      source: 'bucket',
      urn: urnOf(OBJECT_ID),
      objectId: OBJECT_ID,
      region: 'US',
      bucket: { bucketKey: BUCKET, objectKey: 'Synthetic-Architecture.rvt' },
      other: { urn: urnOf(OTHER_ID), objectId: OTHER_ID, why: 'test' },
      writtenAt: '2026-12-30T00:00:00.000Z',
    },
    spikeAccess(SYNTHETIC_SECRETS, recorder.fetch),
    recorder,
    { rooms: { tries: 1, waitMs: 0 }, person: { revitDefaults: [[54.3773, 24.4539]] } },
  );
}

function page(
  measured: SpikeMeasure,
  key: 'pinned' | 'preview',
  over: Partial<SpikePageResult> = {},
): SpikePageResult {
  const ring = measured.placement.ring ?? [];
  return {
    label: measured.label,
    viewerKey: key,
    viewerRequested: key === 'pinned' ? '7.*' : '8.*',
    viewerLoaded: key === 'pinned' ? '7.110.0' : '8.0.1',
    tokenChoice: 'two_legged_one_file',
    savedAt: '2026-12-30T10:00:00.000Z',
    userAgent: 'synthetic',
    timings: { scriptMs: 400, firstPixelMs: 2_500, geometryLoadedMs: 6_000, levelsReadyMs: 6_500 },
    token: {
      calls: [
        { atMs: 0, expiresInS: 180 },
        { atMs: 120_000, expiresInS: 180 },
      ],
      refreshMarginS: 60,
    },
    model: { globalOffset: [0, 0, 0] },
    levels: {
      extensionLoaded: true,
      floors: [{ guid: 'syn-level-0', zMin: 0 }],
      rows: [
        {
          name: 'Level 1',
          guid: 'syn-level-0',
          matchedBy: 'guid',
          zMin: 0,
          deltaModelUnits: 0,
          deltaM: 0,
          isolationLooksRight: true,
        },
      ],
    },
    sheets: {
      rows: [{ guid: 'g', name: 'A101', levelGuids: [], opened: true, ms: 900, looksRight: true }],
    },
    s10a: {
      hasGeolocationData: true,
      boxFrom: 'measure',
      corners: ring.slice(0, 4).map((p) => ({ ours: p, viewer: p, distanceM: 0.2 })),
      maxDistanceM: 0.2,
    },
    s10b: { verdict: 'right', note: 'on the roof' },
    network: {
      hosts: [{ host: 'developer.api.autodesk.com', kinds: ['script'], count: 3 }],
      webSockets: ['wss://cdn.derivative.autodesk.com'],
      openingRequests: { 'cdn.derivative.autodesk.com/modeldata': 12 },
    },
    rooms: { categoryWithGeometry: null, objects: null },
    errors: [],
    ...over,
  };
}

describe('spike:report', () => {
  it('passes S1 to S10 only when the measure, S10(a) on the pinned viewer and S10(b) all agree', async () => {
    const measured = await syntheticMeasure();
    expect(sVerdicts(measured, []).S10).toBe('UNKNOWN');
    const pages = [page(measured, 'pinned'), page(measured, 'preview')];
    const s = sVerdicts(measured, pages);
    expect(s).toEqual({
      S1: 'PASS',
      S2: 'PASS',
      S3: 'PASS',
      S4: 'PASS',
      S5: 'PASS',
      S6: 'PASS',
      S7: 'PASS',
      S8: 'PASS',
      S9: 'PASS',
      S10: 'PASS',
    });
    const md = reportMarkdown({
      measure: measured,
      pages,
      networks: [],
      csp: {
        label: 'synthetic',
        byDirective: { 'script-src-elem': ['https://developer.api.autodesk.com'] },
        reports: 1,
      },
    });
    expect(md).toContain('`AUTODESK_SHAPE_READER_ENABLED` may be set to true');
    expect(md).toContain('`script-src-elem`: `https://developer.api.autodesk.com`');
    expect(md).toContain('[54.3773, 24.4539]');
    expect(md).toContain(urnOf(OBJECT_ID));

    const wrong = [page(measured, 'pinned', { s10b: { verdict: 'wrong', note: '' } })];
    expect(sVerdicts(measured, wrong).S10).toBe('FAIL');
    expect(reportMarkdown({ measure: measured, pages: wrong, networks: [], csp: null })).toContain(
      'stays false',
    );
    const far = page(measured, 'pinned', {
      s10a: { hasGeolocationData: true, boxFrom: 'measure', corners: [], maxDistanceM: 3 },
    });
    expect(sVerdicts(measured, [far]).S1).toBe('FAIL');
  });

  it("judges the page's own items", async () => {
    const measured = await syntheticMeasure();
    const ids = Object.fromEntries(
      pageFindings(page(measured, 'pinned')).map((f) => [f.id, f.verdict]),
    );
    expect(ids).toMatchObject({
      S10a: 'PASS',
      S10b: 'PASS',
      S7: 'PASS',
      'P2-40 floors': 'PASS',
      'P2-40 sheets': 'PASS',
      'P2-41b time': 'PASS',
      'Token margin': 'PASS',
    });
    const slow = pageFindings(page(measured, 'pinned', { timings: { firstPixelMs: 9_000 } }));
    expect(slow.find((f) => f.id === 'P2-41b time')?.verdict).toBe('FAIL');
    expect(measureMarkdown(measured)).toContain('| S4 |');
  });
});

describe('spike:page', () => {
  function fakeRequest(
    method: string,
    url: string,
    body = '',
    headers: Record<string, string> = {},
  ): IncomingMessage {
    const req = Readable.from(body ? [Buffer.from(body)] : []) as unknown as IncomingMessage;
    Object.assign(req, {
      method,
      url,
      headers: { 'content-length': String(Buffer.byteLength(body)), ...headers },
    });
    return req;
  }
  function fakeResponse(): ServerResponse & {
    status: number;
    body: string;
    headers: Record<string, string>;
  } {
    const res = { status: 0, body: '', headers: {} as Record<string, string> } as ServerResponse & {
      status: number;
      body: string;
      headers: Record<string, string>;
    };
    res.writeHead = ((status: number, headers?: Record<string, string>) => {
      res.status = status;
      Object.assign(res.headers, headers ?? {});
      return res;
    }) as typeof res.writeHead;
    res.end = ((chunk?: string) => {
      res.body += chunk ?? '';
      return res;
    }) as typeof res.end;
    return res;
  }

  it('serves the config without a secret, a token of the run only, and saves the results', async () => {
    const measured = await syntheticMeasure();
    const dir = await mkdtemp(path.join(tmpdir(), 'spike-page-'));
    const saved: SpikePageResult[] = [];
    const routes = spikeRoutes({
      measure: measured,
      dir,
      run: { viewerKey: 'pinned', tokenChoice: 'two_legged_one_file', tokenSeconds: 120 },
      token: async () => ({ access_token: 'synthetic-viewer-token', expires_in: 3599 }),
      onResults: (r) => saved.push(r),
    });
    const context = (pathname: string) => ({
      pathname,
      url: new URL(pathname, 'https://localhost'),
      sendJson: () => undefined,
      sendWebFile: async (_relative: string, headers?: Record<string, string>) => {
        expect(headers?.['content-security-policy-report-only']).toBe(SPIKE_CSP_REPORT_ONLY);
      },
    });
    try {
      let res = fakeResponse();
      await routes.handle(
        fakeRequest('GET', '/api/spike/config'),
        res,
        context('/api/spike/config'),
      );
      const config = JSON.parse(res.body);
      expect(config).toMatchObject({
        urn: urnOf(OBJECT_ID),
        viewerVersion: '7.*',
        tokenChoice: 'two_legged_one_file',
      });
      expect(res.body).not.toContain('SYNTHETIC-CLIENT');

      res = fakeResponse();
      await routes.handle(fakeRequest('GET', '/api/spike/token'), res, context('/api/spike/token'));
      expect(JSON.parse(res.body)).toEqual({
        access_token: 'synthetic-viewer-token',
        expires_in: 120,
      });

      res = fakeResponse();
      const other = context('/api/spike/token');
      other.url = new URL('/api/spike/token?choice=two_legged_viewables', 'https://localhost');
      await routes.handle(
        fakeRequest('GET', '/api/spike/token?choice=two_legged_viewables'),
        res,
        other,
      );
      expect(res.status).toBe(403);

      res = fakeResponse();
      await routes.handle(
        fakeRequest('GET', '/api/spike/config', '', { 'sec-fetch-site': 'cross-site' }),
        res,
        context('/api/spike/config'),
      );
      expect(res.status).toBe(403);

      const result = page(measured, 'pinned');
      res = fakeResponse();
      await routes.handle(
        fakeRequest('POST', '/api/spike/results', JSON.stringify(result), {
          'content-type': 'application/json',
        }),
        res,
        context('/api/spike/results'),
      );
      expect(res.status).toBe(200);
      expect(saved).toHaveLength(1);
      expect(
        JSON.parse(await readFile(path.join(dir, 'synthetic.page-pinned.json'), 'utf8')).s10b
          .verdict,
      ).toBe('right');

      res = fakeResponse();
      await routes.handle(
        fakeRequest('POST', '/api/spike/results', JSON.stringify({ ...result, label: 'another' }), {
          'content-type': 'application/json',
        }),
        res,
        context('/api/spike/results'),
      );
      expect(res.status).toBe(400);

      res = fakeResponse();
      await routes.handle(
        fakeRequest(
          'POST',
          '/api/spike/csp',
          JSON.stringify({
            'csp-report': {
              'effective-directive': 'img-src',
              'blocked-uri': 'https://server.arcgisonline.com/ArcGIS/rest/x',
            },
          }),
        ),
        res,
        context('/api/spike/csp'),
      );
      expect(res.status).toBe(204);
      expect(routes.csp().byDirective).toEqual({ 'img-src': ['https://server.arcgisonline.com'] });

      expect(
        await routes.handle(
          fakeRequest('GET', '/spike.html'),
          fakeResponse(),
          context('/spike.html'),
        ),
      ).toBe(true);
      expect(
        await routes.handle(
          fakeRequest('GET', '/index.html'),
          fakeResponse(),
          context('/index.html'),
        ),
      ).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("gives the viewer the tightest token that passed, through the run's own source", async () => {
    const measured = await syntheticMeasure();
    expect(defaultChoice(measured)).toBe('two_legged_one_file');
    expect(defaultChoice({ tokenChecks: [] })).toBe('two_legged_viewables');
    const fake = spikeFake();
    const access = spikeAccess(SYNTHETIC_SECRETS, fake.fetch);
    const token = await pageToken(access, 'two_legged_one_file', OBJECT_ID);
    expect(token?.expires_in).toBeGreaterThan(3000);
    expect(fake.scopes).toEqual([`data:read:${OBJECT_ID}`]);
    expect(await pageToken(access, 'service_account_one_file', OBJECT_ID)).toBeNull();
    const config = pageConfig(measured, {
      viewerKey: 'preview',
      tokenChoice: 'two_legged_one_file',
      tokenSeconds: null,
    });
    expect(config).toMatchObject({ viewerVersion: '8.*', format: 'svf2', metresPerUnit: 0.3048 });
    expect(config.basemap.host).toBe('server.arcgisonline.com');
  });

  it('records the hosts of a run without an id or a signature', () => {
    const log = new NetworkLog();
    log.request(
      'https://cdn.derivative.autodesk.com/modeldata/file/urn:x/y.pf?Signature=SECRET',
      true,
    );
    log.request('https://localhost:8791/spike.html', false);
    log.webSocket('wss://cdn.derivative.autodesk.com/cdnws?token=SECRET');
    const record = log.record('synthetic', 'pinned', {}, ['example.com:443']);
    expect(record.requests).toEqual([
      {
        host: 'cdn.derivative.autodesk.com',
        pathClass: 'cdn.derivative.autodesk.com/modeldata/file',
        count: 1,
        fromWorker: 1,
      },
    ]);
    expect(record.webSockets).toEqual(['wss://cdn.derivative.autodesk.com']);
    expect(JSON.stringify(record)).not.toContain('SECRET');
  });
});
