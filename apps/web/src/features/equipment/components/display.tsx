import type { ReactNode } from 'react';
import { Missing } from '../../../components/data/Missing';
import { ReportedValue } from '../../../components/data/ReportedValue';
import { formatInfoValue } from '../format';

/** A reported number (lib/format-reported) with its unit, or "—" when the API sent null. */
export function NumberOrDash({ value, unit }: { value: number | null; unit?: string }) {
  return value === null ? <Missing /> : <ReportedValue value={value} unit={unit ?? null} />;
}

/** The text, or "—" when it is null or blank. */
export function OrDash({ value }: { value: string | null | undefined }) {
  return value && value.trim() !== '' ? <>{value}</> : <Missing />;
}

/** A label and value row of a definition list. */
export function Field({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[minmax(7rem,40%)_minmax(0,1fr)] gap-x-3 py-1.5 text-sm">
      <dt className="min-w-0 text-fg-muted [overflow-wrap:anywhere]">{label}</dt>
      <dd className="min-w-0 [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}

/**
 * Every key of a DATOMS object (`asset_info`, status details) exactly as sent, in the order it came:
 * the keys differ per DATOMS category, so none is named or picked here. A null value is "—".
 * `truncated` (over 8 KiB) says the object was left out by the API.
 */
export function InfoList({
  info,
  truncated,
  label,
  emptyText,
}: {
  info: Record<string, unknown> | null;
  truncated: boolean;
  label: string;
  emptyText: string;
}) {
  if (truncated) {
    return (
      <p className="text-sm text-fg-muted">
        Too large to show here: DATOMS sent more than 8 KiB, so Nexus left it out.
      </p>
    );
  }
  const entries = Object.entries(info ?? {});
  if (entries.length === 0) return <p className="text-sm text-fg-muted">{emptyText}</p>;
  return (
    <dl aria-label={label} className="divide-y divide-border">
      {entries.map(([key, value]) => (
        <Field key={key} label={<code className="font-mono text-xs">{key}</code>}>
          <OrDash value={formatInfoValue(value)} />
        </Field>
      ))}
    </dl>
  );
}
