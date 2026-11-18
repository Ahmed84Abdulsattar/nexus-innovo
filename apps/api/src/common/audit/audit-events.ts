import type { JsonObject } from './sanitize.js';

/** What an audit row is about: `target_type` and `target_id` of audit.log. */
export interface AuditTarget {
  type: string;
  id: string;
}

/** Before and after values of a change. Secret-looking keys are redacted by the writer. */
interface Change {
  before?: JsonObject | null;
  after?: JsonObject | null;
}

/**
 * Every event the API writes, with the shape of its `details`. Add an event here (and to
 * AUDIT_ACTIONS in @nexus/shared) before writing it; nobody calls the writer with a free-form name.
 */
export type AuditEvent =
  /** A sign-in: the access cache missed and the user was idle for audit.sign_in_gap_minutes (docs/08). */
  | {
      action: 'auth.sign_in';
      target: AuditTarget;
      details: { groupCount: number };
    }
  /** A CSV download (R-50). `rows` is what was streamed; the filter is what was asked for. */
  | {
      action: 'export.explorer_csv';
      target: AuditTarget;
      details: {
        assetIds: string[];
        parameters: string[];
        from: string;
        to: string;
        resolution: string;
        rows?: number;
      };
    }
  /** A core.setting or feature flag edit. Settings whose key looks secret are stored as redacted. */
  | {
      action: 'settings.changed';
      target: AuditTarget;
      details: Change & { key: string };
    }
  /** An Entra group mapped to a role, changed or unmapped (R-60). */
  | {
      action: 'access.group_role_changed';
      target: AuditTarget;
      details: Change & { change: 'added' | 'changed' | 'removed'; groupId: string };
    }
  /** A project granted to or revoked from a user or group (R-60). */
  | {
      action: 'access.project_assignment_changed';
      target: AuditTarget;
      details: {
        change: 'granted' | 'revoked';
        subjectType: 'user' | 'group';
        subjectId: string;
        projectId: string;
      };
    }
  /** An admin edit of a project or its assets (R-63). */
  | {
      action: 'admin.project_changed';
      target: AuditTarget;
      details: Change & {
        change: 'created' | 'updated' | 'assets_assigned';
        assetIds?: string[];
      };
    };

export type AuditActionName = AuditEvent['action'];
