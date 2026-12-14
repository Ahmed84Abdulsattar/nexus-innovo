import type { EnergySummary, EnergyValues, StatusCount } from '@nexus/shared';
import { type ReactNode } from 'react';
import { ReportedValue } from '../../../components/data/ReportedValue';
import { ValuesAsOf } from '../../../components/data/ValuesAsOf';
import { formatCount, formatDubai, UNMAPPED_TYPE_LABEL } from '../format';
import { ClockIcon } from '../../../components/data/ClockIcon';
import { Freshness } from '../../../components/data/Freshness';
import { FRESHNESS_LABELS, freshnessCountParts } from '../../../components/data/labels';
import { StatusTag } from '../../../components/data/StatusTag';

function Tile({
  title,
  children,
  className = '',
}: {
  title: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section
      aria-label={title}
      className={`min-w-0 rounded-lg border border-border border-t-4 border-t-accent bg-surface-raised p-4 text-fg shadow-card ${className}`}
    >
      <h2 className="text-xs font-medium tracking-wide text-fg-muted uppercase">{title}</h2>
      <div className="mt-2">{children}</div>
    </section>
  );
}

/** Asset count per DATOMS status: the label as reported, with the display bucket's colour. */
function StatusCounts({ items, label }: { items: readonly StatusCount[]; label: string }) {
  if (items.length === 0) return null;
  return (
    <ul aria-label={label} className="flex flex-wrap gap-2">
      {items.map((entry) => (
        <li
          key={`${entry.sourceValue ?? ''}|${entry.display}`}
          className="inline-flex items-center gap-2 text-sm"
        >
          <StatusTag sourceValue={entry.sourceValue} display={entry.display} />
          <span className="font-semibold">{formatCount(entry.count)}</span>
        </li>
      ))}
    </ul>
  );
}

/**
 * Freshness counts as labels (ADR 0013): stale (not offline), offline and "no data yet", only those
 * above zero. The API's `stale` includes `offline`, so the first label is the difference. These are
 * labels about the age of the data, never statuses, and they change no colour or count.
 */
function FreshnessCounts({ freshness }: { freshness: EnergySummary['equipment']['freshness'] }) {
  const parts = freshnessCountParts(freshness);
  if (parts.length === 0) {
    return <p className="text-sm text-fg-muted">Every energy asset has recent data.</p>;
  }
  return (
    <ul aria-label="Data freshness counts" className="flex flex-col gap-1 text-sm">
      {parts.map((part) => (
        <li key={part.key} className="inline-flex items-center gap-2">
          {part.key === 'noData' ? null : <ClockIcon />}
          <span className="font-semibold">{formatCount(part.count)}</span>
          <span>{part.label}</span>
        </li>
      ))}
    </ul>
  );
}

/** A site-level record (ADR 0009) with its values exactly as DATOMS sent them. */
function SiteRecord({ item }: { item: EnergyValues }) {
  return (
    <li className="min-w-0 rounded-md border border-border bg-surface p-3">
      <p className="text-sm font-semibold [overflow-wrap:anywhere]">{item.name}</p>
      <Freshness lastPacketAt={item.ts} stale={item.stale} offline={item.offline} />
      <ValuesAsOf ts={item.ts} valuesTs={item.valuesTs} format={formatDubai} className="block" />
      {item.values.length === 0 ? (
        <p className="mt-1 text-sm text-fg-muted">
          <span aria-hidden="true">—</span> no values reported
        </p>
      ) : (
        <dl className="mt-1 grid grid-cols-[minmax(7rem,1fr)_minmax(0,auto)] gap-x-3 text-sm">
          {item.values.map((entry) => (
            <div key={entry.key} className="col-span-2 grid grid-cols-subgrid">
              <dt className="min-w-0 text-fg-muted [overflow-wrap:anywhere]">
                {entry.displayName ?? entry.key}
              </dt>
              <dd className="text-right font-medium">
                <ReportedValue
                  value={entry.value}
                  unit={entry.unit}
                  displayFormat={entry.displayFormat}
                />
              </dd>
            </div>
          ))}
        </dl>
      )}
    </li>
  );
}

/**
 * The energy ribbon (S5-06, R-31): counts of the project's energy assets by type and by DATOMS status
 * label as reported, the newest data time and the freshness labels, from GET .../energy/summary.
 * Nothing is summed across assets: no total load or energy, no ratio, no CO2 (ADR 0014). Site-level
 * records appear here only when DATOMS sent some (ADR 0009).
 */
export function EnergyRibbon({ summary }: { summary: EnergySummary }) {
  const { equipment } = summary;
  const newest = formatDubai(equipment.freshness.newestPacketAt);
  return (
    <div className="flex flex-col gap-3">
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-[minmax(0,0.8fr)_minmax(0,1.4fr)_minmax(0,1.2fr)_minmax(0,0.9fr)]">
        <Tile title="Energy assets">
          <p className="text-3xl font-semibold tracking-tight">{formatCount(equipment.total)}</p>
          <p className="mt-1 text-xs text-fg-muted">
            {newest === null ? (
              FRESHNESS_LABELS.noData
            ) : (
              <>
                Newest data{' '}
                <time
                  dateTime={new Date(equipment.freshness.newestPacketAt as string).toISOString()}
                >
                  {newest}
                </time>
              </>
            )}
          </p>
        </Tile>
        <Tile title="By asset type">
          {equipment.byType.length === 0 ? (
            <p className="text-sm text-fg-muted">No energy assets yet.</p>
          ) : (
            <ul aria-label="Energy assets by type" className="flex flex-col gap-3">
              {equipment.byType.map((type) => {
                const name = type.displayName ?? UNMAPPED_TYPE_LABEL;
                return (
                  <li key={type.assetType ?? '(none)'} className="min-w-0">
                    <p className="flex items-baseline justify-between gap-2 text-sm">
                      <span className="min-w-0 font-medium [overflow-wrap:anywhere]">{name}</span>
                      <span className="font-semibold">{formatCount(type.count)}</span>
                    </p>
                    <div className="mt-1">
                      <StatusCounts items={type.byStatus} label={`${name} by DATOMS status`} />
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </Tile>
        <Tile title="By DATOMS status">
          {equipment.byStatus.length === 0 ? (
            <p className="text-sm text-fg-muted">No energy assets yet.</p>
          ) : (
            <StatusCounts items={equipment.byStatus} label="Energy assets by DATOMS status" />
          )}
        </Tile>
        <Tile title="Data freshness">
          <FreshnessCounts freshness={equipment.freshness} />
        </Tile>
      </div>
      {summary.siteMetrics.length > 0 ? (
        <Tile title="Site-level records">
          <ul className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
            {summary.siteMetrics.map((item) => (
              <SiteRecord key={item.assetId} item={item} />
            ))}
          </ul>
          {summary.siteMetricsTruncated ? (
            <p className="mt-2 text-sm text-fg-muted">More site-level records exist.</p>
          ) : null}
        </Tile>
      ) : null}
    </div>
  );
}
