import type {
  DataIssueReportedAuditDetails,
  DataIssueStatusChangedAuditDetails,
} from '@nexus/shared';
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

type SpatialKind = 'building' | 'level' | 'zone';

/**
 * Every event the API writes, with the shape of its `details`. Add an event here (and to
 * AUDIT_ACTIONS in @nexus/shared) before writing it; the writer refuses an action that is not in
 * AUDIT_ACTIONS.
 */
export type AuditEvent =
  /** A sign-in: the access cache missed and the user was idle for audit.sign_in_gap_minutes (docs/08). */
  | {
      action: 'auth.sign_in';
      target: AuditTarget;
      /** `authMode: 'dev'` marks a local development sign-in, never a real Entra one. */
      details: { groupCount: number; authMode?: 'dev' };
    }
  /** Local development only: the dev sign-in route issued a token for a demo user. */
  | {
      action: 'dev.token_issued';
      target: AuditTarget;
      details: { authMode: 'dev'; userKey: string; oid: string };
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
      details: Change & {
        change: 'added' | 'changed' | 'removed';
        groupId: string;
        roleCode: string;
      };
    }
  /** A role granted to or revoked from a single user (R-60). */
  | {
      action: 'access.user_role_changed';
      target: AuditTarget;
      details: Change & { change: 'granted' | 'revoked'; userId: string; role: string };
    }
  /** A user deactivated or reactivated (access.app_user.is_active, R-60). */
  | {
      action: 'access.user_active_changed';
      target: AuditTarget;
      details: Change & { userId: string };
    }
  /** A project granted to or revoked from a user or group (R-60). */
  | {
      action: 'access.project_assignment_changed';
      target: AuditTarget;
      details: Change & {
        change: 'granted' | 'revoked';
        subjectType: 'user' | 'group';
        subjectId: string;
        projectId: string;
      };
    }
  /** An admin edit of a project, its source links, its spatial rows (building, level, zone) or its assets (R-63). */
  | {
      action: 'admin.project_changed';
      target: AuditTarget;
      details: Change & {
        change:
          | 'created'
          | 'updated'
          /** The project's retired_at was set / cleared (never a delete, S3-09). */
          | 'retired'
          | 'unretired'
          /** A source site id was linked to / unlinked from the project, or a link's feeds_fields changed (ADR 0012). */
          | 'source_linked'
          | 'source_unlinked'
          | 'source_updated'
          | 'assets_assigned'
          | 'assets_unassigned'
          | `${SpatialKind}_${'created' | 'updated' | 'retired'}`;
        projectId?: string;
        assetIds?: string[];
        /** The source link a source_* change is about. */
        linkId?: string;
        sourceSystem?: string;
        externalId?: string;
      };
    }
  /**
   * A data issue report was stored (DI-03, ADR 0016). Target: the data_issue id. The description is never here (user
   * free text); the details are parsed with the strict `dataIssueReportedAuditDetailsSchema` before they are written.
   */
  | {
      action: 'data_issue.reported';
      target: AuditTarget;
      details: DataIssueReportedAuditDetails;
    }
  /**
   * A data issue report was resolved or opened again (DI-04, ADR 0016). Target: the data_issue id. The details are
   * the statuses and the note's length, never the note (parsed with the strict
   * `dataIssueStatusChangedAuditDetailsSchema`). A same-status request changes nothing and writes no row.
   */
  | {
      action: 'data_issue.status_changed';
      target: AuditTarget;
      details: DataIssueStatusChangedAuditDetails;
    }
  /** An admin edit of catalogue mappings: status labels, asset types, parameters, linking items (R-61, R-62), and a retired site record (D21-06j). */
  | {
      action: 'admin.catalogue_changed';
      target: AuditTarget;
      details: Change & {
        kind: 'status_map' | 'asset_type' | 'parameter' | 'link_todo' | 'source_site';
        change: 'created' | 'updated' | 'resolved' | 'ignored' | 'retired';
        /** `source_site`: the project the site is linked to, when it is. */
        projectId?: string;
      };
    };

export type AuditActionName = AuditEvent['action'];

/**
 * Top-level `details` keys that say what happened. When a document is too large, these are kept and
 * everything else (before/after values first) is cut.
 */
export const IDENTIFYING_KEYS = [
  'change',
  'key',
  'kind',
  'groupId',
  'roleCode',
  'userId',
  'role',
  'subjectType',
  'subjectId',
  'projectId',
  'userKey',
  'oid',
  'authMode',
  'groupCount',
] as const;
