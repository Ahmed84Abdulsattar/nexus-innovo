import { mkdtemp, readFile, rm } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { UsageError } from '../../src/lib/args.js';
import { labelsFlag } from '../../src/spike/cli/common.js';
import {
  measureFindings,
  type MeasureFacts,
  type PersonStatements,
} from '../../src/spike/findings.js';
import { measure } from '../../src/spike/measure.js';
import { NetworkLog, defaultChoice, pageToken, parsePageFlags } from '../../src/spike/page-run.js';
import { SPIKE_CSP_REPORT_ONLY, pageConfig, spikeRoutes } from '../../src/spike/page-server.js';
import { createRecorder } from '../../src/spike/recorder.js';
import {
  combinedSVerdicts,
  gateText,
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

/** The same measure as another model: other facts, its findings computed again as spike:measure does. */
function asModel(
  base: SpikeMeasure,
  label: string,
  change: (m: SpikeMeasure) => void,
  person: PersonStatements = {},
): SpikeMeasure {
  const m = structuredClone(base);
  m.label = label;
  change(m);
  const facts: Partial<SpikeMeasure> = { ...m };
  delete facts.findings;
  delete facts.suggestions;
  delete facts.person;
  m.findings = measureFindings(facts as MeasureFacts, person);
  m.person = {
    locationUnset: person.locationUnset === true,
    revitDefaults: person.revitDefaults ?? [],
  };
  return m;
}

const NONCE = 'synthetic-run-nonce-0123456789';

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
    format: 'svf',
    stoppedAt: null,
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
  it('passes an S item only on a model that tests its path: S2 the matrix, S3 the angle, S6 an unset model', async () => {
    const measured = await syntheticMeasure();
    expect(sVerdicts(measured, []).S10).toBe('UNKNOWN');
    const pages = [page(measured, 'pinned'), page(measured, 'preview')];
    // The synthetic model has a refPointTransform: S10(a) tests the matrix path (S2), never the angle path (S3).
    expect(Array.isArray(measured.svf.refPointTransform)).toBe(true);
    expect(sVerdicts(measured, pages)).toEqual({
      S1: 'PASS',
      S2: 'PASS',
      S3: 'UNKNOWN',
      S4: 'PASS',
      S5: 'PASS',
      // Coordinates given with --revit-default are suggestions only.
      S6: 'UNKNOWN',
      S7: 'PASS',
      S8: 'PASS',
      S9: 'PASS',
      S10: 'PASS',
    });
    const md = reportMarkdown([
      {
        measure: measured,
        pages,
        networks: [],
        csp: {
          label: 'synthetic',
          byDirective: { 'script-src-elem': ['https://developer.api.autodesk.com'] },
          reports: 1,
        },
      },
    ]);
    expect(md).toContain('`AUTODESK_SHAPE_READER_ENABLED` stays false');
    expect(md).toContain('S3 needs a model without a matrix and with a non-zero angle');
    expect(md).toContain('S6 needs a model measured with --location-unset');
    expect(md).not.toContain('S2 needs');
    expect(md).toContain('`script-src-elem`: `https://developer.api.autodesk.com`');
    expect(md).toContain('[54.3773, 24.4539]');
    expect(md).toContain(urnOf(OBJECT_ID));

    // A model without a matrix and with an angle: S3 is tested, S2 is not.
    const angled = asModel(measured, 'angled', (m) => {
      delete m.svf.refPointTransform;
      m.svf.angleToTrueNorth = 12.5;
    });
    const angledPages = [page(angled, 'pinned')];
    expect(sVerdicts(angled, angledPages)).toMatchObject({ S2: 'UNKNOWN', S3: 'PASS' });
    // No angle (or a near-zero one): the angle path is not tested either.
    const flat = asModel(measured, 'flat', (m) => {
      delete m.svf.refPointTransform;
      m.svf.angleToTrueNorth = 0.001;
    });
    expect(sVerdicts(flat, [page(flat, 'pinned')])).toMatchObject({ S2: 'UNKNOWN', S3: 'UNKNOWN' });

    // An unset model, stated and refused as unset by the connector's own placement: S6 passes.
    const unset = asModel(
      measured,
      'unset',
      (m) => {
        m.placement = { placed: false, why: 'unset_location' };
      },
      { locationUnset: true },
    );
    expect(sVerdicts(unset, []).S6).toBe('PASS');
    // Each refusal of shape-transform.ts's S6 reading counts: no position, no reference point, an unset position.
    for (const why of ['no_position', 'no_ref_point', 'unset_location']) {
      const refused = asModel(
        measured,
        `refused-${why.replace(/_/g, '-')}`,
        (m) => {
          m.placement = { placed: false, why };
        },
        { locationUnset: true },
      );
      expect(sVerdicts(refused, []).S6, why).toBe('PASS');
    }
    // Another refusal (not "never set") is no proof of S6.
    const otherRefusal = asModel(
      measured,
      'unit-unknown',
      (m) => {
        m.placement = { placed: false, why: 'unit_unknown' };
      },
      { locationUnset: true },
    );
    expect(sVerdicts(otherRefusal, []).S6).not.toBe('PASS');
    // Stated unset, but placed by the connector: S6 fails.
    const placedAnyway = asModel(measured, 'placed-anyway', () => undefined, {
      locationUnset: true,
    });
    expect(sVerdicts(placedAnyway, []).S6).toBe('FAIL');

    // The three together cover every path: the gate opens.
    const all = [
      { measure: measured, pages, networks: [], csp: null },
      { measure: angled, pages: angledPages, networks: [], csp: null },
      { measure: unset, pages: [], networks: [], csp: null },
    ];
    const combined = combinedSVerdicts(all);
    expect(Object.values(combined.verdicts).every((v) => v === 'PASS')).toBe(true);
    expect(combined.passedOn.S3).toEqual(['angled']);
    expect(gateText(all)).toContain('`AUTODESK_SHAPE_READER_ENABLED` may be set to true');
    const both = reportMarkdown(all);
    expect(both).toContain('| S3 | UNKNOWN | **PASS** | UNKNOWN | **PASS** |');
    expect(both).toContain('# Model `angled`');

    const wrong = [page(measured, 'pinned', { s10b: { verdict: 'wrong', note: '' } })];
    expect(sVerdicts(measured, wrong).S10).toBe('FAIL');
    expect(
      reportMarkdown([{ measure: measured, pages: wrong, networks: [], csp: null }]),
    ).toContain('S10 FAILS on `synthetic`');
    const far = page(measured, 'pinned', {
      s10a: { hasGeolocationData: true, boxFrom: 'measure', corners: [], maxDistanceM: 3 },
    });
    expect(sVerdicts(measured, [far]).S1).toBe('FAIL');
    // A FAIL on one model fails the item over all.
    expect(
      combinedSVerdicts([
        { measure: measured, pages: [far], networks: [], csp: null },
        { measure: angled, pages: angledPages, networks: [], csp: null },
      ]).verdicts.S1,
    ).toBe('FAIL');
  });

  it('takes several labels for one report', () => {
    expect(labelsFlag(['node', 'x', '--label', 'tower-a', '--label', 'tower-b'])).toEqual([
      'tower-a',
      'tower-b',
    ]);
    expect(labelsFlag(['node', 'x', '--label', 'a', '--label', 'a'])).toEqual(['a']);
    expect(() => labelsFlag(['node', 'x'])).toThrow(UsageError);
    expect(() => labelsFlag(['node', 'x', '--label', 'Tower A'])).toThrow(/lower case/);
    expect(() => labelsFlag(['node', 'x', '--label'])).toThrow(/needs a value/);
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
      'Token margin': 'MEASURED',
    });
    // A minimal result (the viewer script never loaded): every page item UNKNOWN, never a FAIL.
    const minimal = page(measured, 'pinned', {
      viewerLoaded: null,
      stoppedAt: 'script',
      levels: { extensionLoaded: false, floors: [], rows: [] },
      sheets: { rows: [] },
      s10a: { hasGeolocationData: null, boxFrom: null, corners: [], maxDistanceM: null },
      s10b: { verdict: null, note: '' },
      timings: {},
      token: { calls: [], refreshMarginS: null },
      errors: ['The Autodesk viewer script did not load within 60 s.'],
    });
    const notLoaded = pageFindings(minimal);
    expect(notLoaded.map((f) => f.id)).toEqual(
      pageFindings(page(measured, 'pinned')).map((f) => f.id),
    );
    for (const f of notLoaded) {
      expect(f.verdict, f.id).toBe('UNKNOWN');
      expect(f.evidence.join(' '), f.id).toMatch(/the viewer did not load/i);
    }
    // The viewer loaded but the model did not (stopped before the levels step): the same.
    const noModel = pageFindings(
      page(measured, 'pinned', {
        stoppedAt: 'document',
        levels: { extensionLoaded: false, floors: [], rows: [] },
      }),
    );
    expect(noModel.every((f) => f.verdict === 'UNKNOWN')).toBe(true);
    expect(noModel[0]?.evidence[0]).toContain('stopped at the document step');
    expect(sVerdicts(measured, [minimal]).S7).toBe('UNKNOWN');
    // Stopped after the levels: what was measured counts.
    expect(
      pageFindings(page(measured, 'pinned', { stoppedAt: 'checks' })).find((f) => f.id === 'S10a')
        ?.verdict,
    ).toBe('PASS');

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
      nonce: NONCE,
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

      const tokenContext = (query: string) => {
        const c = context('/api/spike/token');
        c.url = new URL(`/api/spike/token${query}`, 'https://localhost');
        return c;
      };
      // Without the run's nonce, or with another: refused, and no token is asked for.
      for (const query of ['', '?run=guess', `?run=${NONCE}x`]) {
        res = fakeResponse();
        await routes.handle(
          fakeRequest('GET', `/api/spike/token${query}`),
          res,
          tokenContext(query),
        );
        expect(res.status, query).toBe(403);
        expect(res.body).not.toContain('synthetic-viewer-token');
      }

      res = fakeResponse();
      await routes.handle(
        fakeRequest('GET', `/api/spike/token?run=${NONCE}`),
        res,
        tokenContext(`?run=${NONCE}`),
      );
      expect(JSON.parse(res.body)).toEqual({
        access_token: 'synthetic-viewer-token',
        expires_in: 120,
      });

      res = fakeResponse();
      const otherChoice = `?run=${NONCE}&choice=two_legged_viewables`;
      await routes.handle(
        fakeRequest('GET', `/api/spike/token${otherChoice}`),
        res,
        tokenContext(otherChoice),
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
    // When no choice passed, nothing is picked by itself: spike:page needs --choice.
    expect(defaultChoice({ tokenChecks: [] })).toBeNull();
    expect(
      defaultChoice({
        tokenChecks: measured.tokenChecks.map((c) => ({ ...c, verdict: 'FAIL' as const })),
      }),
    ).toBeNull();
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
    // SVF first (the output the shape reader reads), unless --format says otherwise.
    expect(measured.manifest.outputTypes).toEqual(expect.arrayContaining(['svf', 'svf2']));
    expect(config).toMatchObject({ viewerVersion: '8.*', format: 'svf', metresPerUnit: 0.3048 });
    expect(
      pageConfig(measured, {
        viewerKey: 'pinned',
        tokenChoice: 'two_legged_one_file',
        tokenSeconds: null,
        format: 'svf2',
      }).format,
    ).toBe('svf2');
    const svf2Only = structuredClone(measured);
    svf2Only.manifest.outputTypes = ['svf2', 'thumbnail'];
    expect(
      pageConfig(svf2Only, {
        viewerKey: 'pinned',
        tokenChoice: 'two_legged_one_file',
        tokenSeconds: null,
      }).format,
    ).toBe('svf2');
    expect(config.basemap.host).toBe('server.arcgisonline.com');
  });

  it("reads spike:page's command line", async () => {
    const measured = await syntheticMeasure();
    const argv = (...rest: string[]) => ['node', 'page.js', '--label', 'synthetic', ...rest];
    expect(parsePageFlags(argv(), measured)).toEqual({
      viewers: ['pinned', 'preview'],
      choice: 'two_legged_one_file',
      tokenSeconds: 180,
      waitMs: 30 * 60_000,
      versions: { pinned: '7.*', preview: '8.*' },
      format: undefined,
      port: 8791,
      headless: false,
      software: false,
    });
    expect(
      parsePageFlags(
        argv(
          '--viewer',
          'preview',
          '--choice',
          'two_legged_viewables',
          '--token-seconds',
          '90',
          '--wait-minutes',
          '5',
          '--pinned',
          '7.110',
          '--preview',
          '8.0',
          '--format',
          'svf2',
          '--port',
          '8799',
          '--headless',
          '--software',
        ),
        measured,
      ),
    ).toEqual({
      viewers: ['preview'],
      choice: 'two_legged_viewables',
      tokenSeconds: 90,
      waitMs: 5 * 60_000,
      versions: { pinned: '7.110', preview: '8.0' },
      format: 'svf2',
      port: 8799,
      headless: true,
      software: true,
    });
    for (const bad of [
      ['--viewer', 'both-of-them'],
      ['--choice', 'three_legged'],
      ['--token-seconds', '30'],
      ['--wait-minutes', '0'],
      ['--pinned', 'latest'],
      ['--format', 'ifc'],
      ['--port', '5173'],
      ['--port', '55439'],
      ['--port', 'x'],
      ['--choice'],
    ]) {
      expect(() => parsePageFlags(argv(...bad), measured), bad.join(' ')).toThrow(UsageError);
    }
    // No choice passed the measure: an explicit --choice is needed, and is enough.
    expect(() => parsePageFlags(argv(), { tokenChecks: [] })).toThrow(/give --choice explicitly/);
    expect(
      parsePageFlags(argv('--choice', 'two_legged_viewables'), { tokenChecks: [] }).choice,
    ).toBe('two_legged_viewables');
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
