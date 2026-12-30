import {
  SCOPE_VIEWABLES_READ,
  oneFileScope,
} from '../../../../packages/connectors/autodesk-forma/src/endpoints.js';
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

/** The tightest choice that passed `spike:measure`'s pass tests; else the application's `viewables:read`. */
export function defaultChoice(measure: Pick<SpikeMeasure, 'tokenChecks'>): TokenCheck['choice'] {
  for (const choice of CHOICE_ORDER) {
    const check = measure.tokenChecks.find((c) => c.choice === choice);
    if (check && check.thisModel === 200 && check.verdict !== 'FAIL') return choice;
  }
  return 'two_legged_viewables';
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
