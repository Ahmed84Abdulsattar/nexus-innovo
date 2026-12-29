import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { createServer, type Server } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { downloadThroughput, remoteHosts, tcpRoundTrip } from '../src/lib/link.js';

/** The unshaped link to Autodesk (review M1), checked against local servers: no Autodesk in the tests. */
const BODY = Buffer.alloc(2 * 1024 * 1024, 3);
let tcp: Server;
let tcpPort: number;
let http: HttpServer;
let httpPort: number;

beforeAll(async () => {
  tcp = createServer((socket) => socket.end());
  await new Promise<void>((resolve) => tcp.listen(0, '127.0.0.1', resolve));
  tcpPort = (tcp.address() as { port: number }).port;
  http = createHttpServer((req, res) => {
    if (req.url === '/missing') {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    res.end(BODY);
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  httpPort = (http.address() as { port: number }).port;
});
afterAll(async () => {
  await new Promise((resolve) => tcp.close(resolve));
  await new Promise((resolve) => http.close(resolve));
});

describe('the real link to the hosts of route A', () => {
  it('times TCP openings and keeps the median', async () => {
    const answer = await tcpRoundTrip(`127.0.0.1:${tcpPort}`, 3);
    expect(answer.host).toBe(`127.0.0.1:${tcpPort}`);
    expect(answer.samplesMs).toHaveLength(3);
    expect(answer.rttMs).not.toBeNull();
    expect(answer.rttMs).toBeGreaterThanOrEqual(0);
    expect(answer.error).toBeUndefined();
  });

  it('says so when a host cannot be reached, with no number made up', async () => {
    // A port that was open and is closed again.
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const port = (closed.address() as { port: number }).port;
    await new Promise((resolve) => closed.close(resolve));
    const answer = await tcpRoundTrip(`127.0.0.1:${port}`, 2, 2000);
    expect(answer.rttMs).toBeNull();
    expect(answer.samplesMs).toEqual([]);
    expect(answer.error).toBeTruthy();
  });

  it('measures the download rate of a body', async () => {
    const answer = await downloadThroughput(`http://127.0.0.1:${httpPort}/viewer3D.min.js`);
    expect(answer.bytes).toBe(BODY.length);
    expect(answer.error).toBeUndefined();
    expect(answer.ms).not.toBeNull();
  });

  it('reports a refused download as an error, not a rate', async () => {
    const answer = await downloadThroughput(`http://127.0.0.1:${httpPort}/missing`);
    expect(answer).toMatchObject({ bytes: null, mbitPerSecond: null, error: 'HTTP 404' });
  });

  it("leaves this machine's hosts out: route B's origin is not Autodesk", () => {
    expect(
      remoteHosts([
        'localhost:8790',
        '127.0.0.1:8790',
        'developer.api.autodesk.com:443',
        'cdn.derivative.autodesk.com:443',
        'developer.api.autodesk.com:443',
      ]),
    ).toEqual(['cdn.derivative.autodesk.com:443', 'developer.api.autodesk.com:443']);
  });
});
