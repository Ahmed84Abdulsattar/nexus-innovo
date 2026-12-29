import { describe, expect, it } from 'vitest';
import type { AutodeskLink } from '../src/lib/link.js';
import { realLinkWarnings, resultsToMarkdown, type BenchResults } from '../src/lib/report.js';
import type { DeviceProfile, RunRecord } from '../src/lib/runner.js';

const run = (drawn: number, extra: Partial<RunRecord> = {}): RunRecord => ({
  modelId: 'duplex-a',
  route: 'b',
  profile: 'mid-phone',
  cache: 'cold',
  run: 1,
  engine: 'test',
  error: null,
  pixelFirstMs: 100,
  pixelDrawnMs: drawn,
  firstVisibleMs: 100,
  modelLoadedMs: drawn,
  floorsReadyMs: drawn,
  floorCutMs: 50,
  floorCutViewerMs: 40,
  liftCutMs: null,
  liftCutWorkMs: null,
  floorIndex: 1,
  floorName: 'Level 1',
  wireDownBytes: 1000,
  wireUpBytes: 100,
  wireByHost: {},
  bytesTotal: 1000,
  bytesModel: 800,
  bytesViewer: 200,
  bytesOther: 0,
  requests: 3,
  heapPageBytes: null,
  buffersPageBytes: null,
  embedderPageBytes: null,
  heapWorkersBytes: null,
  buffersWorkersBytes: null,
  rendererRssBytes: null,
  gpuRssBytes: null,
  orbitFps: 30,
  orbitP95FrameMs: 40,
  recordedFps: 24,
  viewChanged: null,
  reframed: null,
  detail: {},
  ...extra,
});

const results = (runs: RunRecord[], extra: Partial<BenchResults> = {}): BenchResults => ({
  label: 'test',
  startedAt: '2026-12-29T10:00:00.000Z',
  machine: { platform: 'x', cpu: 'y', cores: 4, memoryGb: 16, node: 'v22' },
  browsers: {},
  profiles: {},
  settings: {
    runs: 3,
    animationMs: 0,
    orbitMs: 5000,
    software: true,
    floor: null,
    originRttMs: 20,
  },
  conversions: [],
  routeA: {},
  skipped: [],
  runs,
  ...extra,
});

describe('the report', () => {
  it('leaves a run whose viewer area moved out of the medians, and says how many (review H1)', () => {
    const markdown = resultsToMarkdown(
      results([
        run(1000),
        run(1200),
        run(5000, {
          viewChanged: 'the viewer area changed after it was read: 412×300 became 412×250',
        }),
      ]),
    );
    expect(markdown).toContain('Route B (n=2)');
    expect(markdown).toContain('| **Model drawn** (screen) | 1100 ms / 1200 ms |');
    expect(markdown).toContain('1 run(s) left out of the medians');
    expect(markdown).toContain('412×300 became 412×250');
  });

  it('leaves out a route A run whose camera was framed again after the load (re-check 2, L1)', () => {
    const markdown = resultsToMarkdown(
      results([
        run(1000, { route: 'a' }),
        run(1400, { route: 'a' }),
        run(900, {
          route: 'a',
          reframed: 'the camera was framed again after the load: the model box changed',
        }),
      ]),
    );
    expect(markdown).toContain('Route A (n=2)');
    expect(markdown).toContain('| **Model drawn** (screen) | 1200 ms / 1400 ms |');
    expect(markdown).toContain('**Route A: 1 run(s) left out of the medians');
    expect(markdown).toContain('the model box changed');
  });

  it('reports the frames the recording took per second (review L4)', () => {
    const markdown = resultsToMarkdown(results([run(1000), run(1000, { recordedFps: 30 })]));
    expect(markdown).toContain(
      '| Frames recorded per second (the cost of the recording) | 27.0 / 30.0 |',
    );
  });

  it("states the origin's added round trip, and the real link to Autodesk when route A ran (review M1)", () => {
    const plain = resultsToMarkdown(results([run(1000)]));
    expect(plain).toContain('20 ms of round trip more than the profile');
    expect(plain).not.toContain('The real link to Autodesk');

    const withLink = resultsToMarkdown(
      results([run(1000)], {
        autodeskLink: {
          measuredAt: '2026-12-29T10:30:00.000Z',
          hosts: [
            { host: 'developer.api.autodesk.com:443', rttMs: 182.4, samplesMs: [180, 182.4, 190] },
            {
              host: 'cdn.derivative.autodesk.com:443',
              rttMs: null,
              samplesMs: [],
              error: 'timeout',
            },
          ],
          throughput: {
            url: 'https://example.invalid/viewer3D.min.js',
            bytes: 4 * 1024 * 1024,
            ms: 800,
            mbitPerSecond: 41.9,
          },
        },
      }),
    );
    expect(withLink).toContain('developer.api.autodesk.com:443 182.4 ms');
    expect(withLink).toContain('a lower bound: one download');
    expect(withLink).toContain('cdn.derivative.autodesk.com:443 — (timeout)');
    expect(withLink).toContain('at least 41.9 Mbit/s (4.00 MB of the viewer script;');
  });

  it('says in bold when the real link limited route A for a profile (re-check 2, L2)', () => {
    const laptop: DeviceProfile = {
      id: 'laptop',
      label: 'laptop',
      cpuSlowdown: 1,
      network: { downloadBps: 50_000_000, uploadBps: 20_000_000, rttMs: 25 },
      viewport: { width: 1366, height: 768 },
    };
    const phone: DeviceProfile = {
      id: 'mid-phone',
      label: 'mid phone',
      cpuSlowdown: 4,
      network: { downloadBps: 9_000_000, uploadBps: 3_000_000, rttMs: 150 },
      viewport: { width: 412, height: 915 },
    };
    const link = (mbit: number, rttMs: number): AutodeskLink => ({
      measuredAt: '2026-12-29T10:30:00.000Z',
      hosts: [{ host: 'developer.api.autodesk.com:443', rttMs, samplesMs: [rttMs] }],
      throughput: { url: 'x', bytes: 1, ms: 1, mbitPerSecond: mbit },
    });
    const profiles = { laptop, 'mid-phone': phone };
    // A fast, near link limits neither profile.
    expect(realLinkWarnings(link(200, 20), profiles)).toEqual([]);
    // 30 Mbit/s is below the laptop's 50, and 180 ms is more than 1.5 × 25 ms: the laptop only.
    const slow = realLinkWarnings(link(30, 180), profiles);
    expect(slow).toHaveLength(1);
    expect(slow[0]).toContain(
      '**laptop: route A was limited by the real link; its times are pessimistic for this profile**',
    );
    expect(slow[0]).toContain('at least 30 Mbit/s');
    expect(slow[0]).toContain('180 ms');
    // 240 ms is more than 1.5 × 150 ms: the phone too.
    expect(realLinkWarnings(link(30, 240), profiles)).toHaveLength(2);
  });
});
