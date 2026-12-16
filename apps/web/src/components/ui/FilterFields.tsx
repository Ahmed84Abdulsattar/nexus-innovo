import { useId, useState } from 'react';
import { dubaiDaysWindow } from '../../lib/dubai-days';

/** The filter controls the list pages share: a labelled select and a range of Dubai days. 44 px high. */
export const filterInputClass =
  'mt-1 block min-h-11 w-full rounded-md border border-border-strong bg-surface-raised px-2 text-sm text-fg disabled:opacity-60';
export const filterLabelClass = 'min-w-0 text-xs font-medium text-fg-muted';

export interface SelectOption {
  value: string;
  label: string;
}

export function SelectField({
  label,
  allLabel,
  value,
  options,
  onChange,
  disabled = false,
}: {
  label: string;
  /** The first option, with the value `''`: no filter. */
  allLabel: string;
  value: string;
  options: readonly SelectOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  return (
    <label className={filterLabelClass}>
      {label}
      <select
        className={filterInputClass}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
      >
        <option value="">{allLabel}</option>
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </label>
  );
}

/**
 * A range of Dubai days. Only a range the API takes is passed on: a date being typed goes through years such as 0002,
 * and the list then keeps the last good dates and the fields say why.
 */
export function DubaiDatesFields({
  from = '',
  to = '',
  maxDays,
  onChange,
}: {
  from: string | undefined;
  to: string | undefined;
  /** The longest range the API takes. */
  maxDays: number;
  onChange: (range: { from: string; to: string }) => void;
}) {
  const hint = useId();
  const [typed, setTyped] = useState({ from, to, given: `${from}|${to}` });
  // Other dates from outside ("Back", a link) replace what was typed.
  const given = `${from}|${to}`;
  if (typed.given !== given) setTyped({ from, to, given });
  const valid = dubaiDaysWindow(typed.from, typed.to, maxDays) !== null;
  const change = (patch: { from?: string; to?: string }) => {
    const next = { ...typed, ...patch };
    setTyped(next);
    if (dubaiDaysWindow(next.from, next.to, maxDays)) onChange({ from: next.from, to: next.to });
  };
  return (
    <fieldset className="mt-3 flex flex-wrap items-end gap-3">
      <legend className="text-xs font-medium text-fg-muted">
        Custom dates (Dubai days, at most {maxDays} days)
      </legend>
      {(['from', 'to'] as const).map((end) => (
        <label key={end} className={filterLabelClass}>
          {end === 'from' ? 'From' : 'To'}
          <input
            type="date"
            className={filterInputClass}
            value={typed[end]}
            min="2000-01-02"
            aria-invalid={valid ? undefined : true}
            aria-describedby={valid ? undefined : hint}
            onChange={(event) => change({ [end]: event.target.value })}
          />
        </label>
      ))}
      {valid ? null : (
        <p id={hint} className="basis-full text-sm font-medium">
          <span aria-hidden="true">! </span>
          These dates are not a range of at most {maxDays} days. The list still shows the dates
          before.
        </p>
      )}
    </fieldset>
  );
}
