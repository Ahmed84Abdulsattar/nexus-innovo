import { type BeforeApplicationShutdown, Inject, Injectable, Logger } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../../config/env.js';

/**
 * What the limit needs of Node's response: whether the client has left, when it is closed, how to end it, and its
 * socket's byte count for the log line (`null` once the socket has been detached from the response).
 */
export interface SendingResponse {
  destroyed: boolean;
  socket: { bytesWritten: number } | null;
  once(event: 'close', listener: () => void): unknown;
  destroy(): unknown;
}

/** One running export, as the controller sees it: the time (epoch ms) at which it is cut. */
export interface ExportWatch {
  /** Moves earlier, never later, when the API is stopping (`beforeApplicationShutdown`). */
  readonly cutAt: number;
}

/**
 * On SIGTERM every running export is cut within this time (Q291). It must leave room, inside the api's
 * `terminationGracePeriodSeconds` of 75 s (infra/modules/containerApps.bicep), for the cut itself, the close of
 * the response and of the HTTP server, and the close of the database pool and the LISTEN connection
 * (`onApplicationShutdown`). infra/scripts/alert-signals.test.mjs keeps it at least 10 s below the grace.
 */
export const EXPORT_SHUTDOWN_CUT_MS = 55_000;

/** Why an export was cut: its limit ran out, or the API is stopping. */
type CutReason = 'limit' | 'shutdown';

interface Running {
  readonly response: SendingResponse;
  readonly userId: string;
  readonly startedAt: number;
  cutAt: number;
  reason: CutReason;
  timer: NodeJS.Timeout | undefined;
}

/**
 * The longest a CSV export request may take, from its start to its last byte (`EXPORT_MAX_SEND_SECONDS`, docs/10
 * `POST /explorer/export`). The read (with its own deadline, EXPORT_DEADLINE_MS) and the send both fit in it.
 *
 * An export holds its slot until its response is closed (export-limiter.ts: 1 a user, 2 an instance). A client
 * that stops reading, or reads a few bytes at a time, would hold it without end, and two such clients would stop
 * the export for everyone on the instance. So each export gets a timer, started when the request starts: when it
 * runs out the connection is destroyed, the response closes, and the slot is freed by the same path as for a
 * client that left. The timer is cleared when the response closes first (sent whole, or the client left). The
 * read is told the same time (`cutAt`), so no statement runs past it.
 *
 * The cut is by time alone, not by progress: a client that reads slowly but steadily is cut as well. The default
 * of 230 s is sized so that this does not happen to a real download, and so that the whole request, read and send,
 * ends from Nexus, with its log line, before the ingress's own request timeout of about 240 s drops the connection
 * (docs/04, Q580).
 *
 * When the API is stopping, every running export is cut within EXPORT_SHUTDOWN_CUT_MS (a shorter time left is
 * kept), so that the process stops cleanly inside the platform's grace period.
 */
@Injectable()
export class ExportSendLimit implements BeforeApplicationShutdown {
  private readonly logger = new Logger(ExportSendLimit.name);
  /** Milliseconds. Not readonly: the tests set a short one. */
  maxSendMs: number;
  private readonly running = new Set<Running>();
  private stopping = false;

  constructor(@Inject(APP_CONFIG) config: AppConfig) {
    this.maxSendMs = config.explorer.exportMaxSendSeconds * 1000;
  }

  /**
   * Starts the timer for one export request, when the request starts. `userId` is Nexus's own id of the caller: it
   * is the only thing about the request in the log line (no name, no address, nothing of the query). `sent_bytes`
   * is what the socket has written so far, headers included (and, on a kept-alive connection, earlier answers too),
   * so a client that stalled can be told from a slow honest one.
   */
  watch(response: SendingResponse, userId: string): ExportWatch {
    const startedAt = Date.now();
    const entry: Running = {
      response,
      userId,
      startedAt,
      cutAt: startedAt + this.maxSendMs,
      reason: 'limit',
      timer: undefined,
    };
    if (response.destroyed) return entry;
    if (this.stopping) this.shorten(entry, startedAt);
    this.running.add(entry);
    this.schedule(entry);
    response.once('close', () => {
      clearTimeout(entry.timer);
      this.running.delete(entry);
    });
    return entry;
  }

  /**
   * The read stopped because the request's time ran out (its last statement was cancelled at `cutAt`, which may
   * come a moment before the timer): cut now, with the same log line, instead of answering 503. Does nothing
   * when the time has not run out, or when the response is closed already.
   */
  cutIfDue(watch: ExportWatch): void {
    const entry = watch as Running;
    if (!this.running.has(entry) || Date.now() < entry.cutAt) return;
    clearTimeout(entry.timer);
    this.cut(entry);
  }

  /** SIGTERM or SIGINT (Q291): every running export ends within EXPORT_SHUTDOWN_CUT_MS. */
  beforeApplicationShutdown(): void {
    this.stopping = true;
    const now = Date.now();
    for (const entry of this.running) {
      if (this.shorten(entry, now)) this.schedule(entry);
    }
  }

  /** Moves the cut to the shutdown time when that comes first. True when it moved. */
  private shorten(entry: Running, now: number): boolean {
    const atShutdown = now + EXPORT_SHUTDOWN_CUT_MS;
    if (atShutdown >= entry.cutAt) return false;
    entry.cutAt = atShutdown;
    entry.reason = 'shutdown';
    return true;
  }

  private schedule(entry: Running): void {
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => this.cut(entry), Math.max(0, entry.cutAt - Date.now()));
    // The timer adds nothing that keeps the process alive: the open socket would anyway.
    entry.timer.unref();
  }

  private cut(entry: Running): void {
    this.running.delete(entry);
    const sentBytes = entry.response.socket?.bytesWritten ?? 0;
    const afterMs = entry.cutAt - entry.startedAt;
    const why =
      entry.reason === 'shutdown' ? 'the API is stopping' : 'the file was not taken in time';
    this.logger.warn(
      `csv_export_cut user=${entry.userId} reason=${entry.reason} after_ms=${afterMs} sent_bytes=${sentBytes}: ${why}, the connection was closed`,
    );
    entry.response.destroy();
  }
}
