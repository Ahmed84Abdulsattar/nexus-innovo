import type { IntegrationRun } from '@nexus/shared';
import { When } from './format';

/** The plain-words note for a part of a job that is switched off, with the code and the time the run recorded it. */
export function OffNotice({
  title,
  body,
  code,
  run,
}: {
  title: string;
  body: string;
  code: string;
  run: IntegrationRun;
}) {
  return (
    <div
      role="group"
      aria-label={title}
      data-code={code}
      className="mb-3 rounded-md border border-l-4 border-border border-l-status-off bg-surface p-3 text-sm"
    >
      <p className="font-semibold">{title}</p>
      <p className="mt-1 [overflow-wrap:anywhere]">{body}</p>
      <p className="mt-1 text-xs text-fg-muted">
        Recorded as <code>{code}</code> by the run at <When iso={run.startedAt} />.
      </p>
    </div>
  );
}
