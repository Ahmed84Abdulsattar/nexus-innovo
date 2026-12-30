import {
  SCOPE_VIEWABLES_READ,
  oneFileScope,
} from '../../../../packages/connectors/autodesk-forma/src/endpoints.js';
import { UsageError, flag, has } from '../lib/args.js';
import { DEFAULT_PORT } from '../lib/paths.js';
import { VIEWER_VERSIONS } from './page-server.js';
import { pathClass } from './shared/checks.js';
import type { SpikeMeasure, SpikeNetwork, TokenCheck, ViewerKey } from './shared/types.js';
import type { SpikeAccess } from './tokens.js';

/**
 * WHAT `spike:page` NEEDS BESIDE THE BROWSER (P2-41a-PREP), testable: which token the viewer gets, how that token is
 * had, and the network record of one viewer's run.
 */

/** The tightest choice first (ADR 0025 decision 7): a one-file token, the service account's before the two-legged. */
export const CHOICE_ORDER: readonly TokenCheck['choice'][] = [
  'service_account_one_file',
  'two_legged_one_file',
  'service_account_viewables',
  'two_legged_viewables',
];

/**
 * The tightest choice that passed `spike:measure`'s pass tests, or null when none did: then `spike:page` needs an
 * explicit `--choice` (a person decides what the viewer gets, nothing falls back by itself).
 */
export function defaultChoice(
  measure: Pick<SpikeMeasure, 'tokenChecks'>,
): TokenCheck['choice'] | null {
  for (const choice of CHOICE_ORDER) {
    const check = measure.tokenChecks.find((c) => c.choice === choice);
    if (check && check.thisModel === 200 && check.verdict !== 'FAIL') return choice;
  }
  return null;
}

/** What `spike:page`'s command line asks for, checked. */
export interface PageFlags {
  viewers: ViewerKey[];
  choice: TokenCheck['choice'];
  tokenSeconds: number;
  waitMs: number;
  versions: Record<ViewerKey, string>;
  /** The viewer's format; default: SVF when the manifest has it (the shape reader reads SVF), else SVF2. */
  format: 'svf' | 'svf2' | undefined;
  port: number;
  headless: boolean;
  software: boolean;
}

export function parsePageFlags(
  argv: readonly string[],
  measure: Pick<SpikeMeasure, 'tokenChecks'>,
): PageFlags {
  const which = flag('viewer', argv) ?? 'both';
  if (!['pinned', 'preview', 'both'].includes(which))
    throw new UsageError('--viewer is pinned, preview or both.');
  const viewers: ViewerKey[] = which === 'both' ? ['pinned', 'preview'] : [which as ViewerKey];
  const given = flag('choice', argv);
  const choice = (given ?? defaultChoice(measure)) as TokenCheck['choice'] | null;
  if (choice === null) {
    throw new UsageError(
      `No token choice passed spike:measure: give --choice explicitly (${CHOICE_ORDER.join(', ')}).`,
    );
  }
  if (!CHOICE_ORDER.includes(choice))
    throw new UsageError(`--choice is one of ${CHOICE_ORDER.join(', ')}.`);
  const tokenSeconds = Number(flag('token-seconds', argv) ?? '180');
  const waitMs = Number(flag('wait-minutes', argv) ?? '30') * 60_000;
  if (
    !Number.isFinite(tokenSeconds) ||
    tokenSeconds < 60 ||
    !Number.isFinite(waitMs) ||
    waitMs <= 0
  )
    throw new UsageError('--token-seconds is 60 or more; --wait-minutes is more than 0.');
  const versions: Record<ViewerKey, string> = {
    pinned: flag('pinned', argv) ?? VIEWER_VERSIONS.pinned,
    preview: flag('preview', argv) ?? VIEWER_VERSIONS.preview,
  };
  for (const v of Object.values(versions)) {
    if (!/^\d+(\.(\d+|\*)){0,2}$/.test(v))
      throw new UsageError('A viewer version is like 7.*, 7.110 or 8.*.');
  }
  const format = flag('format', argv);
  if (format !== undefined && format !== 'svf' && format !== 'svf2')
    throw new UsageError('--format is svf or svf2.');
  const port = Number(flag('port', argv) ?? DEFAULT_PORT + 1);
  if (
    !Number.isInteger(port) ||
    port < 1024 ||
    port > 65535 ||
    [3000, 5173, 55439].includes(port) ||
    (port >= 5671 && port <= 5673)
  )
    throw new UsageError(
      '--port is a free port from 1024 to 65535 (never 3000, 5173, 5671 to 5673 or 55439).',
    );
  return {
    viewers,
    choice,
    tokenSeconds,
    waitMs,
    versions,
    format,
    port,
    headless: has('headless', argv),
    software: has('software', argv),
  };
}

/** A read token of a choice for the viewer, or null when the run has no source for it. Never logged. */
export async function pageToken(
  access: Pick<SpikeAccess, 'twoLegged' | 'serviceAccount'>,
  choice: TokenCheck['choice'],
  objectId: string,
  now: () => number = Date.now,
): Promise<{ access_token: string; expires_in: number } | null> {
  const source = choice.startsWith('two_legged') ? access.twoLegged : access.serviceAccount;
  if (!source) return null;
  const scopes = choice.endsWith('one_file') ? [oneFileScope(objectId)] : [SCOPE_VIEWABLES_READ];
  const token = await source.getToken({ scopes });
  return {
    access_token: token.accessToken,
    expires_in: Math.max(0, Math.floor((token.expiresAtMs - now()) / 1000)),
  };
}

/** The browser's requests of one viewer's run, by host and path class (no id, no query, no signature). */
export class NetworkLog {
  readonly #requests = new Map<
    string,
    { host: string; pathClass: string; count: number; fromWorker: number }
  >();
  readonly #sockets = new Set<string>();

  request(address: string, fromWorker: boolean): void {
    let host: string;
    try {
      host = new URL(address).host;
    } catch {
      return;
    }
    if (host.startsWith('localhost') || host.startsWith('127.0.0.1')) return;
    const cls = pathClass(address);
    const key = `${host}\n${cls}`;
    const entry = this.#requests.get(key) ?? { host, pathClass: cls, count: 0, fromWorker: 0 };
    entry.count += 1;
    if (fromWorker) entry.fromWorker += 1;
    this.#requests.set(key, entry);
  }

  webSocket(address: string): void {
    try {
      const url = new URL(address);
      this.#sockets.add(`${url.protocol}//${url.host}`);
    } catch {
      this.#sockets.add('(not an address)');
    }
  }

  record(
    label: string,
    viewerKey: ViewerKey,
    proxyHosts: SpikeNetwork['proxyHosts'],
    proxyRefused: string[],
  ): SpikeNetwork {
    return {
      label,
      viewerKey,
      requests: [...this.#requests.values()].sort(
        (a, b) => a.host.localeCompare(b.host) || b.count - a.count,
      ),
      webSockets: [...this.#sockets].sort(),
      proxyHosts,
      proxyRefused: [...proxyRefused].sort(),
    };
  }
}
