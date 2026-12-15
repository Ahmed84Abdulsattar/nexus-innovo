import { useContext } from 'react';
import { Button } from '../../../components/ui';
import { cn } from '../../../components/ui/cn';
import { REPORT_LABEL } from '../labels';
import { ReportContext, useCanReport, type ReportTarget } from '../report';

/** A speech bubble with lines: a note from a person, not an alarm sign. */
function NoteIcon() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      className="size-5 shrink-0"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M4 5h16v11H11l-4 4v-4H4z" />
      <path d="M8 9h8M8 12.5h5" />
    </svg>
  );
}

/**
 * Opens the "Report a data issue" dialog for what this part of the screen shows. Nothing is rendered without
 * `data_issue.report`. `about` names the subject for screen readers ("Report a data issue: DG-01"), because a page
 * holds several of these buttons. `label="icon"` is for rows; `"icon-on-phone"` drops the words below `md`.
 */
export function ReportDataIssueButton({
  target,
  about,
  label = 'text',
  variant = 'ghost',
  className,
}: {
  target: ReportTarget;
  about: string;
  label?: 'text' | 'icon' | 'icon-on-phone';
  variant?: 'secondary' | 'ghost';
  className?: string;
}) {
  const open = useContext(ReportContext);
  const can = useCanReport();
  if (!can || open === null) return null;
  return (
    <Button
      variant={variant}
      aria-haspopup="dialog"
      aria-label={`${REPORT_LABEL}: ${about}`}
      title={label === 'text' ? undefined : REPORT_LABEL}
      className={cn(
        'shrink-0 whitespace-nowrap',
        label === 'text' ? '' : label === 'icon' ? 'px-2' : 'max-md:px-2',
        className,
      )}
      onClick={(event) => open(target, event.currentTarget)}
    >
      <NoteIcon />
      {label === 'icon' ? null : (
        <span className={label === 'icon-on-phone' ? 'max-md:hidden' : undefined}>
          {REPORT_LABEL}
        </span>
      )}
    </Button>
  );
}
