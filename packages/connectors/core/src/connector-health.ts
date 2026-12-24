/**
 * Shapes shared by the phase 2 connector interfaces (`DailyFactConnector`, `CameraConnector`,
 * `ModelSourceConnector`; ADR 0020 decision 5, docs/07b-other-sources.md). `SourceConnector` does not use them.
 */

/** Every call of a phase 2 connector takes a `signal`: the job runner aborts it at the call timeout, at the job's
 * maximum run time and when the leader lock is lost. A connector passes it to every request it makes. */
export interface ConnectorCallOptions {
  signal?: AbortSignal;
}

/**
 * The answer of `health()`: one cheap, read-only request to the source (or none, when the connector can tell without
 * one). It never throws for "the source is down": that is `ok: false` with a code.
 */
export interface ConnectorHealth {
  ok: boolean;
  checkedAt: Date;
  /**
   * A fixed, short code owned by the connector (for example `auth`, `timeout`, `unreachable`), absent when `ok`.
   * Never a vendor message, a URL or a host name: this is stored and shown on the admin health screen.
   */
  code?: string;
}
