import type { ReactNode } from 'react';
import { Missing } from '../../../components/data/Missing';
import { ReportedValue } from '../../../components/data/ReportedValue';
import { formatInfoValue, nameplateLabel, nameplateUnit } from '../format';

/** A reported number (lib/format-reported) with its unit, or "—" when the API sent null. */
export function NumberOrDash({ value, unit }: { value: number | null; unit?: string | null }) {
  return value === null ? <Missing /> : <ReportedValue value={value} unit={unit ?? null} />;
}

/**
 * The text, or "—" when it is null or blank. A unit from the API (`nameplate.units`, Q85) follows
 * the text as plain text; a "—" never gets one.
 */
export function OrDash({
  value,
  unit,
}: {
  value: string | null | undefined;
  unit?: string | null;
}) {
  return value && value.trim() !== '' ? (
    <>
      {value}
      {unit ? ` ${unit}` : null}
    </>
  ) : (
    <Missing />
  );
}

/**
 * A nameplate field's label: the API's label for the key when it sent one (Q85), else `fallback`.
 * The key itself stays visible under an API label, so the DATOMS field can still be found.
 */
export function NameplateLabel({
  labels,
  keyName,
  fallback,
}: {
  labels: Record<string, string> | undefined;
  keyName: string;
  fallback: ReactNode;
}) {
  const label = nameplateLabel({ labels }, keyName);
  if (label === null) return <>{fallback}</>;
  return (
    <>
      {label}
      <code className="block font-mono text-xs">{keyName}</code>
    </>
  );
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
 * `truncated` (over 8 KiB) says the object was left out by the API. For a nameplate, `units` and
 * `labels` are the API's per-key unit and label (Q85): the label replaces the key (which stays under
 * it), the unit follows a value; both as plain text, and nothing when the API sent none.
 */
export function InfoList({
  info,
  truncated,
  label,
  emptyText,
  units,
  labels,
}: {
  info: Record<string, unknown> | null;
  truncated: boolean;
  label: string;
  emptyText: string;
  units?: Record<string, string>;
  labels?: Record<string, string>;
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
        <Field
          key={key}
          label={
            <NameplateLabel
              labels={labels}
              keyName={key}
              fallback={<code className="font-mono text-xs">{key}</code>}
            />
          }
        >
          <OrDash value={formatInfoValue(value)} unit={nameplateUnit({ units }, key)} />
        </Field>
      ))}
    </dl>
  );
}
