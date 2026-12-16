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

export function DubaiDatesFields({
  from,
  to,
  maxDays,
  onChange,
}: {
  from: string | undefined;
  to: string | undefined;
  /** The longest range the API takes. */
  maxDays: number;
  onChange: (patch: { from?: string | undefined; to?: string | undefined }) => void;
}) {
  return (
    <fieldset className="mt-3 flex flex-wrap items-end gap-3">
      <legend className="text-xs font-medium text-fg-muted">
        Custom dates (Dubai days, at most {maxDays} days)
      </legend>
      <label className={filterLabelClass}>
        From
        <input
          type="date"
          className={filterInputClass}
          value={from ?? ''}
          min="2000-01-02"
          onChange={(event) => onChange({ from: event.target.value || undefined })}
        />
      </label>
      <label className={filterLabelClass}>
        To
        <input
          type="date"
          className={filterInputClass}
          value={to ?? ''}
          min="2000-01-02"
          onChange={(event) => onChange({ to: event.target.value || undefined })}
        />
      </label>
    </fieldset>
  );
}
