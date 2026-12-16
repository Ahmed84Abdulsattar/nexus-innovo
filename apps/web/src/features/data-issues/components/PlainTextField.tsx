import { DATA_ISSUE_TEXT_MAX_CHARS } from '@nexus/shared';
import { useId, type Ref } from 'react';
import { cn } from '../../../components/ui/cn';
import { storedLength } from '../text';

const numbers = new Intl.NumberFormat('en-AE');

/** The text box of a description or a resolution note: its label, a live count of what is stored, and the problem. */
export function PlainTextField({
  ref,
  label,
  value,
  onChange,
  problem,
  readOnly,
  required = false,
  className,
}: {
  ref?: Ref<HTMLTextAreaElement>;
  label: string;
  value: string;
  onChange: (value: string) => void;
  problem: string | undefined;
  readOnly: boolean;
  required?: boolean;
  className?: string;
}) {
  const id = useId();
  const countId = `${id}-count`;
  const problemId = `${id}-problem`;
  const length = storedLength(value);
  return (
    <div className={className}>
      <label htmlFor={id} className="block text-sm font-medium">
        {label}
      </label>
      <textarea
        ref={ref}
        id={id}
        dir="auto"
        rows={5}
        required={required}
        value={value}
        readOnly={readOnly}
        aria-invalid={problem ? true : undefined}
        aria-describedby={cn(countId, problem && problemId)}
        onChange={(event) => onChange(event.target.value)}
        className={cn(
          'mt-1 block min-h-28 w-full resize-y rounded-md border bg-surface-raised p-3 text-sm text-fg',
          problem ? 'border-error' : 'border-border-strong',
        )}
      />
      <p id={countId} className="mt-1 text-xs text-fg-muted" data-count="">
        {length === null
          ? `More than ${numbers.format(DATA_ISSUE_TEXT_MAX_CHARS)}`
          : numbers.format(length)}{' '}
        of {numbers.format(DATA_ISSUE_TEXT_MAX_CHARS)} characters
      </p>
      {problem ? (
        <p id={problemId} role="alert" className="mt-1 text-sm font-medium">
          <span aria-hidden="true">! </span>
          {problem}
        </p>
      ) : null}
    </div>
  );
}
