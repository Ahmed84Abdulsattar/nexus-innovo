// pnpm demo:test (node --test). The process control of the laptop demo (P2-24) on real processes, on this
// machine's own platform: CI runs it on Linux (job test) and on Windows (job demo-windows), so the Windows paths of
// lib.mjs run for real there: pnpm through cmd.exe, Get-CimInstance Win32_Process and taskkill.
// It starts one titled node process that starts one child, as demo:start starts the API (which starts nothing) and
// Vite (which starts esbuild), then stops it with stopProcess. No port is bound and no database is touched; the
// logs go to a temporary folder.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import {
  baseEnv,
  commandLineOf,
  isAlive,
  isOurProcess,
  processOwnership,
  REPO_ROOT,
  runPnpm,
  sleep,
  startDetached,
  stopProcess,
  windowsDescendants,
} from './lib.mjs';

const logDir = mkdtempSync(join(tmpdir(), 'nexus-demo-process-test-'));
const started = [];
after(() => {
  // Nothing may outlive the test, whatever failed.
  for (const pid of started) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* gone */
    }
  }
  rmSync(logDir, { recursive: true, force: true });
});

/** The parent prints its child's pid, then both wait for ever. */
const PARENT = [
  "const { spawn } = require('node:child_process');",
  "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e3)'], { stdio: 'ignore' });",
  "console.log('child ' + child.pid);",
  'setInterval(() => {}, 1e3);',
].join('\n');

async function startParent() {
  const title = `nexus-demo-${randomBytes(4).toString('hex')}-api`;
  const spec = { name: 'api', cwd: REPO_ROOT, command: process.execPath, args: [`--title=${title}`, '-e', PARENT], title };
  const { pid, logFile } = startDetached(spec, baseEnv(), { logDir });
  started.push(pid);
  let childPid;
  for (let i = 0; i < 100 && childPid === undefined; i += 1) {
    await sleep(100);
    const match = /child (\d+)/.exec(readFileSync(logFile, 'utf8'));
    if (match) childPid = Number(match[1]);
  }
  assert.ok(childPid, 'the parent started its child');
  started.push(childPid);
  return { entry: { name: 'api', pid, title }, childPid };
}

test('pnpm runs through the platform shell (cmd.exe on Windows)', () => {
  assert.doesNotThrow(() => runPnpm('pnpm --version', ['--version'], { env: baseEnv() }));
});

test('a titled demo process is ours; another live pid is not; stopProcess stops it and its child', async () => {
  const { entry, childPid } = await startParent();
  assert.ok(isAlive(entry.pid) && isAlive(childPid));

  const line = commandLineOf(entry.pid);
  assert.equal(typeof line, 'string', 'the command line was read (Get-CimInstance on Windows, ps elsewhere)');
  assert.ok(line.includes(entry.title), 'it carries the title');
  assert.equal(processOwnership(entry), 'ours');
  assert.equal(isOurProcess(entry), true);

  // Another live pid: this test's own process does not carry the title.
  assert.equal(processOwnership({ ...entry, pid: process.pid }), 'other');
  assert.equal(isOurProcess({ ...entry, pid: process.pid }), false);
  // The child does not carry the title either: stop never takes it for a demo process of its own.
  assert.equal(isOurProcess({ ...entry, pid: childPid }), false);

  if (process.platform === 'win32') {
    // The child, and the console host Windows gives a detached process (conhost.exe), by ParentProcessId.
    assert.ok(windowsDescendants(entry.pid).includes(childPid), 'Win32_Process lists the child by ParentProcessId');
  }

  assert.deepEqual(await stopProcess(entry), { stopped: true, survivors: [] }, 'the parent and every listed child stopped');
  for (let i = 0; i < 40 && isAlive(childPid); i += 1) await sleep(250);
  assert.equal(isAlive(entry.pid), false, 'the parent is gone');
  assert.equal(isAlive(childPid), false, 'the child is gone');
  assert.equal(processOwnership(entry), 'gone');
  assert.equal(isAlive(process.pid), true, 'the test itself still runs');
});
