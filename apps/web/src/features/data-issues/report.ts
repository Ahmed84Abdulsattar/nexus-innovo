import {
  createDataIssueBodySchema,
  type CreateDataIssueBody,
  type DataIssueContext,
  type EnergyValues,
  type LiveValue,
} from '@nexus/shared';
import { createContext, useContext } from 'react';
import { hasPermission, useAccess } from '../../auth';

/**
 * What a report is about: only what the screen already shows. A snapshot taken when the button is pressed, so a
 * refresh behind the dialog never changes what the user is describing.
 */
export interface ReportTarget {
  context: DataIssueContext;
  /** `name: null` when the screen does not know it (shown as "—"). */
  project: { id: string; name: string | null };
  asset?: { id: string; name: string | null } | undefined;
  parameter?: { key: string; displayName: string | null } | undefined;
  /** The reading time on screen, or the start of the chart range. Sent. */
  dataFrom?: string | null | undefined;
  /** The end of the chart range. Sent. */
  dataTo?: string | null | undefined;
  /** The value as the page shows it, for the user's own reference. Never sent (ADR 0016 item 5). */
  shown?:
    | {
        value: LiveValue['value'];
        unit: string | null;
        displayFormat: LiveValue['displayFormat'];
        /** The time the page shows for this value. */
        at: string | null;
      }
    | undefined;
}

export type OpenReport = (target: ReportTarget, opener: HTMLElement) => void;

/** Set by DataIssueProvider (the app shell). Without it there is no dialog, so no button is shown. */
export const ReportContext = createContext<OpenReport | null>(null);

/** True when the buttons are shown: the dialog exists and the user holds `data_issue.report`. */
export function useCanReport(): boolean {
  const open = useContext(ReportContext);
  return hasPermission(useAccess(), 'data_issue.report') && open !== null;
}

/**
 * The time a report from an energy screen (Q142, Ahmed 2026-12-15) or the device card header (Q151) names: the reading
 * the shown values came from,
 * so the time of the last real values when newer readings carried none (Q93). Null when no value is shown: never the
 * time of the page or of its last refresh.
 */
export const shownValuesTime = (
  item: Pick<EnergyValues, 'ts' | 'valuesTs' | 'values'>,
): string | null => (item.values.length === 0 ? null : (item.valuesTs ?? item.ts));

export type ReportFields = Omit<CreateDataIssueBody, 'description'>;

/**
 * The fields of the request without the description. The time goes along only when the API accepts it (the shared
 * schema decides: for example a chart range longer than a report may name, or one that ends in the future). Otherwise
 * the time is left out and `timeLeftOut` is true, so the dialog never promises to send what the API would refuse,
 * and never sends a time the page did not show.
 */
export function reportFields(target: ReportTarget): { fields: ReportFields; timeLeftOut: boolean } {
  const about: ReportFields = {
    projectId: target.project.id,
    ...(target.asset ? { assetId: target.asset.id } : {}),
    ...(target.asset && target.parameter ? { parameterKey: target.parameter.key } : {}),
    context: target.context,
  };
  if (!target.dataFrom) return { fields: about, timeLeftOut: false };
  const fields: ReportFields = {
    ...about,
    dataFrom: target.dataFrom,
    ...(target.dataTo ? { dataTo: target.dataTo } : {}),
  };
  // Any accepted description: only the problems of the two times are read.
  const checked = createDataIssueBodySchema.safeParse({ ...fields, description: '-' });
  const timeLeftOut =
    checked.error?.issues.some(
      (issue) => issue.path[0] === 'dataFrom' || issue.path[0] === 'dataTo',
    ) ?? false;
  return { fields: timeLeftOut ? about : fields, timeLeftOut };
}

/** One subject, whatever the time: the text typed for it is kept until it is sent. */
export const subjectKey = (target: ReportTarget): string =>
  JSON.stringify([
    target.context,
    target.project.id,
    target.asset?.id ?? null,
    target.parameter?.key ?? null,
  ]);
