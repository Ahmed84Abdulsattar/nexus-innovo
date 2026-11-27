import { Injectable, Logger } from '@nestjs/common';

/**
 * What an admin change affected, for the in-process "access changed" signal (docs/08 section 4).
 * S4-02 subscribes to close the live connections of the affected users and of the affected
 * `project:{id}` groups, so a revoked user stops receiving data at once, not after the next token.
 *
 * The database announces the same changes to every API instance's access cache (NOTIFY nexus_access,
 * a trigger in db/schema.sql). This signal is separate: it is emitted by the instance that handled the
 * request, after the change has committed, and it carries ids only.
 */
export interface AccessChanged {
  /** The audit action of the change. */
  action:
    | 'access.group_role_changed'
    | 'access.user_role_changed'
    | 'access.user_active_changed'
    | 'access.project_assignment_changed'
    /** A project was retired or restored (S3-09): its `project:{id}` live group must be closed or reopened. */
    | 'admin.project_changed';
  /**
   * Users known to be affected: the user named by the change, or for a group the users whose last
   * token carried the group. Other users who are in the group but have not signed in since Nexus
   * stored groups are covered by the access cache notification, not by this list.
   */
  userIds: string[];
  /** Projects whose scope changed (a grant or revoke), if any. */
  projectIds: string[];
  /** The group involved, if any (lower-case Entra group id). */
  groupId?: string;
}

export type AccessChangedHandler = (event: AccessChanged) => void | Promise<void>;

@Injectable()
export class AccessChangedBus {
  private readonly logger = new Logger(AccessChangedBus.name);
  private readonly handlers = new Set<AccessChangedHandler>();

  /** Returns the function that removes the handler. */
  subscribe(handler: AccessChangedHandler): () => void {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  /** Call once per committed change. A failing handler never fails the request that made the change. */
  emit(event: AccessChanged): void {
    for (const handler of this.handlers) {
      try {
        const result = handler(event);
        if (result instanceof Promise) {
          result.catch((error: unknown) => this.logFailure(event, error));
        }
      } catch (error) {
        this.logFailure(event, error);
      }
    }
  }

  private logFailure(event: AccessChanged, error: unknown): void {
    this.logger.error(
      JSON.stringify({
        event: 'access_changed.handler_failed',
        action: event.action,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  }
}
