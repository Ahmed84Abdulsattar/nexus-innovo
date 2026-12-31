import { AUTODESK_SOURCE_SYSTEM, BIM_SOURCE_SYNC_JOB } from '@nexus/shared';
import type { Database } from '@nexus/db';
import { sql } from 'kysely';

/**
 * P2-25-PREP (Q830, Q834): what `pnpm demo:start --real` prints at its end about the first real model-source run:
 * its status and how many calls it made to Autodesk (Q527: the count is checked against Autodesk's own on the first
 * real run). Read from the demo database only (`integration.sync_run`, `core.source_system`), never from Autodesk.
 */
export interface RealRunSummary {
  /** `core.source_system.enabled` of the model source is false (or no row): the job skips every run (Q717). */
  killSwitchOff: boolean;
  /** The newest finished run that started at or after `since`, if any. */
  run?: {
    status: string;
    /** `sync_run.api_calls`. */
    apiCalls: number;
    /** `details.calls`: the requests the connector reported. */
    reportedCalls: number | null;
    notShownCount: number | null;
    finishedAt: Date;
  };
}

export async function readRealRunSummary(db: Database, since: Date): Promise<RealRunSummary> {
  const source = await db
    .selectFrom('core.source_system')
    .select('enabled')
    .where('code', '=', AUTODESK_SOURCE_SYSTEM)
    .executeTakeFirst();
  const row = await db
    .selectFrom('integration.sync_run')
    .select([
      'status',
      'api_calls',
      'finished_at',
      sql<number | null>`(details->>'calls')::int`.as('reported_calls'),
      sql<number | null>`(details->>'notShownCount')::int`.as('not_shown_count'),
    ])
    .where('source_system', '=', AUTODESK_SOURCE_SYSTEM)
    .where('job', '=', BIM_SOURCE_SYNC_JOB)
    .where('started_at', '>=', since)
    .where('finished_at', 'is not', null)
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst();
  return {
    killSwitchOff: source?.enabled !== true,
    ...(row
      ? {
          run: {
            status: row.status,
            apiCalls: row.api_calls,
            reportedCalls: row.reported_calls,
            notShownCount: row.not_shown_count,
            finishedAt: row.finished_at as Date,
          },
        }
      : {}),
  };
}

/** The lines start prints. No address, no key: counts and words only. */
export function formatRealRunSummary(summary: RealRunSummary, waitedSeconds: number): string[] {
  if (summary.killSwitchOff) {
    return [
      'The model source is switched off (core.source_system.enabled is false for autodesk_forma, Q717): ' +
        'bim-source-sync skips every run, so no call was made to Autodesk.',
    ];
  }
  if (!summary.run) {
    return [
      `The first model-source run had not finished after ${waitedSeconds} s. ` +
        'It goes on in the background: pnpm demo:check --real shows it when it has.',
    ];
  }
  const r = summary.run;
  return [
    `First model-source run: ${r.status}, ${r.apiCalls} calls to Autodesk` +
      (r.reportedCalls !== null && r.reportedCalls !== r.apiCalls
        ? ` (the connector reported ${r.reportedCalls})`
        : '') +
      (r.notShownCount !== null
        ? `, ${r.notShownCount} things it could not show (Admin, Integration health)`
        : '') +
      '.',
    "Q527: compare this count with the Autodesk application's own usage for the same minutes, once, on the first real run.",
  ];
}
