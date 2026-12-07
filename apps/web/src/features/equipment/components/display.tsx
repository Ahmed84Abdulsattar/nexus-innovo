import type { ReactNode } from 'react';
import { markerToken } from '../../../components/map';
import { ReportedValue } from '../../../components/data/ReportedValue';
import { Tag } from '../../../components/ui';
import {
  formatDubai,
  formatInfoValue,
  nameplateLabel,
  nameplateUnit,
  NO_STATUS_LABEL,
} from '../format';

/** "—" for a value the API sent as null, with "No data yet" for screen readers (docs/11 rule 3). */
export function Missing({ children }: { children?: ReactNode }) {
  return (
    <span className="text-fg-muted">
      <span aria-hidden="true">—</span>
      <span className="sr-only">No data yet</span>
      {children}
    </span>
  );
}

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

/**
 * A DATOMS status: the label exactly as DATOMS reported it (`sourceValue`) with the colour of the
 * Nexus display bucket (`display`, from the status map). No status yet, or a label nobody mapped,
 * is the neutral hollow dot. The text is always there, so colour is never the only signal (docs/11).
 */
export function StatusTag({
  sourceValue,
  display,
}: {
  sourceValue: string | null;
  display: string;
}) {
  const token = markerToken({ kind: 'asset', colorKey: display });
  return (
    <Tag
      label={sourceValue && sourceValue.trim() !== '' ? sourceValue : NO_STATUS_LABEL}
      token={token}
      hollow={token === 'status-unknown'}
    />
  );
}

export function ClockIcon() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 16 16"
      className="size-3.5 shrink-0"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
    >
      <circle cx="8" cy="8" r="6.5" />
      <path d="M8 4v4l2.5 1.5" />
    </svg>
  );
}

/**
 * Freshness of an asset's data (ADR 0013, docs/11 rule 3): "Offline", "Stale" or "Updated hh:mm",
 * with the time of the last packet. These are labels about the age of the data, never statuses, and
 * they never change a colour. The flags come from the API; nothing is worked out here. No packet at
 * all is "—" with "No data yet".
 */
export function Freshness({
  lastPacketAt,
  stale,
  offline,
}: {
  lastPacketAt: string | null;
  stale: boolean;
  offline: boolean;
}) {
  const when = formatDubai(lastPacketAt);
  if (when === null) {
    return (
      <span className="text-xs text-fg-muted">
        <span aria-hidden="true">— </span>No data yet
      </span>
    );
  }
  const label = offline ? 'Offline' : stale ? 'Stale' : null;
  return (
    <span
      className="inline-flex flex-wrap items-center gap-x-1 text-xs text-fg-muted"
      data-stale={stale || undefined}
      data-offline={offline || undefined}
    >
      {label ? <ClockIcon /> : null}
      {label ? <span className="font-semibold text-fg">{label}</span> : null}
      {label ? <span aria-hidden="true">·</span> : null}
      <span>{label ? 'last data' : 'Updated'}</span>
      <time dateTime={new Date(lastPacketAt as string).toISOString()}>{when}</time>
    </span>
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
