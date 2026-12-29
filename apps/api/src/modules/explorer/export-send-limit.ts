import { Inject, Injectable, Logger } from '@nestjs/common';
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

/**
 * The longest a CSV export may take to send (`EXPORT_MAX_SEND_SECONDS`, docs/10 `POST /explorer/export`).
 *
 * An export holds its slot until its response is closed (export-limiter.ts: 1 a user, 2 an instance). A client
 * that stops reading, or reads a few bytes at a time, would hold it without end, and two such clients would stop
 * the export for everyone on the instance. So each export gets a timer: when it runs out the connection is
 * destroyed, the response closes, and the slot is freed by the same path as for a client that left. The timer is
 * cleared when the response closes first (sent whole, or the client left).
 *
 * The cut is by time alone, not by progress: a client that reads slowly but steadily is cut as well. The default
 * of 230 s is sized so that this does not happen to a real download, and so that the cut comes from Nexus, with its
 * log line, before the ingress's own request timeout of about 240 s drops the connection (docs/04, Q580).
 */
@Injectable()
export class ExportSendLimit {
  private readonly logger = new Logger(ExportSendLimit.name);
  /** Milliseconds. Not readonly: the tests set a short one. */
  maxSendMs: number;

  constructor(@Inject(APP_CONFIG) config: AppConfig) {
    this.maxSendMs = config.explorer.exportMaxSendSeconds * 1000;
  }

  /**
   * Starts the timer for one response that is about to be sent. `userId` is Nexus's own id of the caller: it is
   * the only thing about the request in the log line (no name, no address, nothing of the query). `sent_bytes` is
   * what the socket has written so far, headers included (and, on a kept-alive connection, earlier answers too),
   * so a client that stalled can be told from a slow honest one.
   */
  watch(response: SendingResponse, userId: string): void {
    if (response.destroyed) return;
    const limitMs = this.maxSendMs;
    const timer = setTimeout(() => {
      const sentBytes = response.socket?.bytesWritten ?? 0;
      this.logger.warn(
        `csv_export_cut user=${userId} after_ms=${limitMs} sent_bytes=${sentBytes}: the file was not taken in time, the connection was closed`,
      );
      response.destroy();
    }, limitMs);
    // The timer adds nothing that keeps the process alive: the open socket would anyway.
    timer.unref();
    response.once('close', () => clearTimeout(timer));
  }
}
