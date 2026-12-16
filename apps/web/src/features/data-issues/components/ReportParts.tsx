import type { ReactNode } from 'react';
import type { MyDataIssueItem } from '../../../api/queries';
import { Missing } from '../../../components/data/Missing';
import { cn } from '../../../components/ui/cn';
import { formatDubaiFull } from '../../../lib/format-dubai';
import { contextLabel } from '../labels';
import { UserText } from './UserText';

/** The pieces "My reports" and the recipients' tab both show of a report, exactly as stored. */

export function When({ iso }: { iso: string | null }) {
  const text = formatDubaiFull(iso);
  return text === null || iso === null ? (
    <Missing srLabel="Not recorded" />
  ) : (
    <time dateTime={iso}>{text}</time>
  );
}

export function Pair({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-fg-muted">{label}</dt>
      <dd className="text-sm [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}

/** What the report is about. `asset`: the asset's name drawn another way (a link); by default as text. */
export function ReportSubject({
  item,
  asset = item.asset ? <bdi>{item.asset.name}</bdi> : null,
}: {
  item: Pick<
    MyDataIssueItem,
    'project' | 'asset' | 'parameter' | 'dataFrom' | 'dataTo' | 'context'
  >;
  asset?: ReactNode;
}) {
  return (
    <>
      <Pair label="Project">
        <bdi>{item.project.name}</bdi>
      </Pair>
      <Pair label="Asset">{asset ?? <Missing srLabel="None named" />}</Pair>
      <Pair label="Parameter">
        {item.parameter ? (
          <bdi>
            {item.parameter.displayName ?? (
              <code className="font-mono text-xs">{item.parameter.key}</code>
            )}
          </bdi>
        ) : (
          <Missing srLabel="None named" />
        )}
      </Pair>
      <Pair label="Time of the data">
        {item.dataFrom ? (
          <>
            <When iso={item.dataFrom} />
            {item.dataTo ? (
              <>
                {' '}
                to <When iso={item.dataTo} />
              </>
            ) : null}
          </>
        ) : (
          <Missing srLabel="None named" />
        )}
      </Pair>
      <Pair label="Sent from">{contextLabel(item.context)}</Pair>
    </>
  );
}

/** When a report was resolved, by whom (only recipients are told) and the note. */
export function Resolution({
  at,
  by,
  note,
  className,
  clampNote = false,
}: {
  at: string | null;
  /** The resolver. Left out where the API does not send it ("My reports"). */
  by?: ReactNode;
  note: string | null;
  className?: string;
  /** Only the first lines of the note. */
  clampNote?: boolean;
}) {
  return (
    <div className={cn('border-l-4 border-border pl-3', className)}>
      <p className="text-sm font-medium">
        Resolved <When iso={at} />
        {by ? <> by {by}</> : null}
      </p>
      <p className="mt-1 text-xs text-fg-muted">Note</p>
      {note ? (
        <UserText text={note} clamp={clampNote} className="text-sm" />
      ) : (
        <Missing srLabel="No note" className="text-sm" />
      )}
    </div>
  );
}
