import type { DataIssueContext, DataIssueStatus } from '@nexus/shared';

/**
 * The words of the data issue screens. UI vocabulary of Nexus's own workflow (ADR 0016), not DATOMS data: nothing here
 * is a DATOMS status, category or severity.
 */
export const REPORT_LABEL = 'Report a data issue';

/** Fixed text (plan DI-05 step 1). */
export const REPORT_HINT =
  "Describe what looks wrong. Do not include personal information. Nexus does not change DATOMS data; this goes to the admins, leadership and the project's managers.";

const CONTEXT_LABELS: Record<DataIssueContext, string> = {
  device_card: 'Device card',
  asset_panel: 'Asset panel',
  equipment: 'Equipment table',
  energy: 'Energy',
  project: 'Project page',
  equipment_box: 'Equipment box on the project page',
  energy_box: 'Energy box on the project page',
  explorer: 'Data explorer',
};

/** Where a report was sent from, in words; a context this build does not know is shown as stored. */
export const contextLabel = (context: string): string =>
  Object.hasOwn(CONTEXT_LABELS, context) ? CONTEXT_LABELS[context as DataIssueContext] : context;

export const STATUS_LABELS: Record<DataIssueStatus, string> = {
  open: 'Open',
  resolved: 'Resolved',
};

/** Above the recipients' list (plan DI-06 step 4). Fixed text. */
export const RECEIVED_NOTE =
  'Reports sent by Nexus users about data they saw. They are not DATOMS events and do not change any data.';

export const MY_REPORTS_PATH = '/data-issues/mine';
