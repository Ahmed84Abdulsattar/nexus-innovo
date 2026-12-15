import type { EquipmentItem, EquipmentSort } from '@nexus/shared';
import { Fragment, useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router';
import { Table, TBody, Td, Th, THead, Tr } from '../../../components/ui';
import { formatDubai, formatDubaiFull, nameplateUnit, TYPED_NAMEPLATE_KEYS } from '../format';
import { Freshness } from '../../../components/data/Freshness';
import { Missing } from '../../../components/data/Missing';
import { StatusTag } from '../../../components/data/StatusTag';
import { ReportDataIssueButton } from '../../data-issues';
import { Field, InfoList, NameplateLabel, NumberOrDash, OrDash } from './display';

/** Where a row links to. The table's own URL travels along, so the card can link back to this view. */
export const deviceCardPath = (id: string) => `/assets/${encodeURIComponent(id)}`;

/** The open project as a data issue report names it; the name is null until it is read. */
type ReportProject = { id: string; name: string | null };

const reportTarget = (item: EquipmentItem, project: ReportProject) => ({
  context: 'equipment' as const,
  project,
  asset: { id: item.id, name: item.name },
});

type SortKey = 'name' | 'type' | 'status' | 'statusSince' | 'lastPacket';

/** The first click on a time column shows the newest first; text columns start A to Z. */
const FIRST: Record<SortKey, EquipmentSort> = {
  name: 'name',
  type: 'type',
  status: 'status',
  statusSince: '-statusSince',
  lastPacket: '-lastPacket',
};

function nextSort(current: EquipmentSort, key: SortKey): EquipmentSort {
  if (current === key) return `-${key}` as EquipmentSort;
  if (current === `-${key}`) return key;
  return FIRST[key];
}

function SortHeader({
  label,
  sortKey,
  sort,
  onSort,
}: {
  label: string;
  sortKey: SortKey;
  sort: EquipmentSort;
  onSort: (sort: EquipmentSort) => void;
}) {
  const direction =
    sort === sortKey ? 'ascending' : sort === `-${sortKey}` ? 'descending' : undefined;
  return (
    <Th aria-sort={direction ?? 'none'} className="px-2 py-1">
      <button
        type="button"
        onClick={() => onSort(nextSort(sort, sortKey))}
        className="inline-flex min-h-11 items-center gap-1 rounded-md px-2 text-left font-medium uppercase hover:text-fg"
      >
        {label}
        <span aria-hidden="true" className="w-3 text-fg">
          {direction === 'ascending' ? '▲' : direction === 'descending' ? '▼' : ''}
        </span>
      </button>
    </Th>
  );
}

function makeModel(item: EquipmentItem) {
  const text = [item.nameplate.make, item.nameplate.model].filter(Boolean).join(' ');
  return text === '' ? null : text;
}

/** "Status since", with "observed by Nexus" said once in the column header. */
function Since({ iso }: { iso: string | null }) {
  const text = formatDubai(iso);
  return text ? <time dateTime={iso ?? undefined}>{text}</time> : <Missing />;
}

/**
 * The fields of one asset that do not fit a column: DATOMS identity fields and every `asset_info`
 * key exactly as DATOMS sent it (docs/10: the keys differ per category, so no column is made of them).
 */
export function NameplateDetails({ item }: { item: EquipmentItem }) {
  return (
    <div className="grid gap-4 md:grid-cols-2">
      <dl aria-label={`${item.name} DATOMS fields`} className="divide-y divide-border">
        <Field label="DATOMS ID">{item.externalId}</Field>
        <Field label="Lifecycle status">
          <OrDash value={item.lifecycleStatus} />
        </Field>
        <Field label="In DATOMS since">
          <OrDash value={formatDubaiFull(item.createdAt)} />
        </Field>
        <Field
          label={
            <NameplateLabel
              labels={item.nameplate.labels}
              keyName={TYPED_NAMEPLATE_KEYS.capacity}
              fallback="Capacity"
            />
          }
        >
          <OrDash
            value={item.nameplate.capacity}
            unit={nameplateUnit(item.nameplate, TYPED_NAMEPLATE_KEYS.capacity)}
          />
        </Field>
        <Field label="Category">
          <OrDash value={item.category} />
        </Field>
      </dl>
      <div className="min-w-0">
        {/* Not a heading: the row sits inside the table, below the page's h1. */}
        <p className="mb-1 text-xs font-medium tracking-wide text-fg-muted uppercase">
          Nameplate as reported by DATOMS
        </p>
        <InfoList
          info={item.nameplate.info}
          truncated={item.nameplate.infoTruncated}
          units={item.nameplate.units}
          labels={item.nameplate.labels}
          label={`${item.name} nameplate`}
          emptyText="DATOMS sent no nameplate fields for this asset."
        />
      </div>
    </div>
  );
}

function NameCell({ item, search }: { item: EquipmentItem; search: string }) {
  // The project travels along, so the card keeps the project items in the main nav.
  const { projectId } = useParams();
  return (
    <>
      <Link
        to={deviceCardPath(item.id)}
        state={{ from: search, projectId }}
        className="inline-flex min-h-11 items-center font-semibold underline underline-offset-2 [overflow-wrap:anywhere]"
      >
        {item.name}
      </Link>
      <span className="block text-xs text-fg-muted">
        <span className="sr-only">DATOMS ID </span>
        {item.externalId}
      </span>
    </>
  );
}

/** The table from `md` up (docs/11 "Tables"). It scrolls sideways inside its own region. */
export function EquipmentTable({
  items,
  sort,
  onSort,
  showSite,
  search,
  project,
}: {
  items: readonly EquipmentItem[];
  sort: EquipmentSort;
  onSort: (sort: EquipmentSort) => void;
  /** Only when at least one row has a DATOMS site name (no empty column, docs/11 rule 8). */
  showSite: boolean;
  search: string;
  project: ReportProject;
}) {
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const toggle = (id: string) =>
    setOpen((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const columns = showSite ? 11 : 10;
  return (
    <Table label="Equipment" className="min-w-[72rem]">
      <THead>
        <tr>
          <SortHeader label="Name" sortKey="name" sort={sort} onSort={onSort} />
          <SortHeader label="Type" sortKey="type" sort={sort} onSort={onSort} />
          <Th>DATOMS category</Th>
          <Th>Make and model</Th>
          <Th>Serial</Th>
          <Th className="text-right">kVA</Th>
          <SortHeader label="DATOMS status" sortKey="status" sort={sort} onSort={onSort} />
          <SortHeader label="Status since" sortKey="statusSince" sort={sort} onSort={onSort} />
          <SortHeader label="Last data" sortKey="lastPacket" sort={sort} onSort={onSort} />
          {showSite ? <Th>DATOMS site</Th> : null}
          <Th>
            <span className="sr-only">Details</span>
          </Th>
        </tr>
      </THead>
      <TBody>
        {items.map((item) => {
          const expanded = open.has(item.id);
          const detailsId = `equipment-details-${item.id}`;
          return (
            <Fragment key={item.id}>
              <Tr>
                <Td className="py-1 align-top">
                  <NameCell item={item} search={search} />
                </Td>
                <Td className="align-top">
                  <OrDash value={item.assetTypeName ?? item.assetType} />
                </Td>
                <Td className="align-top">
                  <OrDash value={item.categoryName} />
                </Td>
                <Td className="align-top">
                  <OrDash value={makeModel(item)} />
                </Td>
                <Td className="align-top">
                  <OrDash value={item.nameplate.serialNo} />
                </Td>
                <Td className="text-right align-top">
                  <NumberOrDash
                    value={item.nameplate.ratedKva}
                    unit={nameplateUnit(item.nameplate, TYPED_NAMEPLATE_KEYS.ratedKva)}
                  />
                </Td>
                <Td className="align-top">
                  <StatusTag sourceValue={item.statusSourceValue} display={item.statusDisplay} />
                </Td>
                <Td className="align-top whitespace-nowrap">
                  <Since iso={item.statusSince} />
                </Td>
                <Td className="align-top">
                  <Freshness
                    lastPacketAt={item.lastPacketAt}
                    stale={item.stale}
                    offline={item.offline}
                  />
                </Td>
                {showSite ? (
                  <Td className="align-top">
                    <OrDash value={item.siteName} />
                  </Td>
                ) : null}
                <Td className="py-1 align-top">
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      aria-expanded={expanded}
                      aria-controls={detailsId}
                      aria-label={`${expanded ? 'Hide' : 'Show'} nameplate of ${item.name}`}
                      onClick={() => toggle(item.id)}
                      className="inline-flex min-h-11 items-center gap-1 rounded-md px-2 text-sm font-medium whitespace-nowrap hover:bg-surface"
                    >
                      Nameplate
                      <span aria-hidden="true">{expanded ? '▴' : '▾'}</span>
                    </button>
                    <ReportDataIssueButton
                      label="icon"
                      about={item.name}
                      target={reportTarget(item, project)}
                    />
                  </div>
                </Td>
              </Tr>
              {expanded ? (
                <tr id={detailsId} className="bg-surface/60">
                  <td colSpan={columns} className="px-4 pt-1 pb-4">
                    <NameplateDetails item={item} />
                  </td>
                </tr>
              ) : null}
            </Fragment>
          );
        })}
      </TBody>
    </Table>
  );
}

function CardField({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-fg-muted">{label}</dt>
      <dd className="text-sm [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}

/** Phones get cards with the key fields (docs/11 "Tables"); the nameplate folds behind a disclosure. */
export function EquipmentCards({
  items,
  showSite,
  search,
  project,
}: {
  items: readonly EquipmentItem[];
  showSite: boolean;
  search: string;
  project: ReportProject;
}) {
  return (
    <ul aria-label="Equipment" className="flex flex-col gap-3">
      {items.map((item) => (
        <li
          key={item.id}
          className="min-w-0 rounded-lg border border-border bg-surface-raised p-3 shadow-card"
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0">
              <NameCell item={item} search={search} />
            </div>
            <StatusTag sourceValue={item.statusSourceValue} display={item.statusDisplay} />
          </div>
          <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-2">
            <CardField label="Type">
              <OrDash value={item.assetTypeName ?? item.assetType} />
            </CardField>
            <CardField label="DATOMS category">
              <OrDash value={item.categoryName} />
            </CardField>
            <CardField label="Make and model">
              <OrDash value={makeModel(item)} />
            </CardField>
            <CardField label="Serial">
              <OrDash value={item.nameplate.serialNo} />
            </CardField>
            <CardField label="kVA">
              <NumberOrDash
                value={item.nameplate.ratedKva}
                unit={nameplateUnit(item.nameplate, TYPED_NAMEPLATE_KEYS.ratedKva)}
              />
            </CardField>
            <CardField label="Status since (observed by Nexus)">
              <Since iso={item.statusSince} />
            </CardField>
            <CardField label="Last data">
              <Freshness
                lastPacketAt={item.lastPacketAt}
                stale={item.stale}
                offline={item.offline}
              />
            </CardField>
            {showSite ? (
              <CardField label="DATOMS site">
                <OrDash value={item.siteName} />
              </CardField>
            ) : null}
          </dl>
          <details className="mt-2">
            <summary className="min-h-11 cursor-pointer py-3 text-sm font-medium">
              Nameplate
            </summary>
            <div className="pt-1">
              <NameplateDetails item={item} />
            </div>
          </details>
          <ReportDataIssueButton
            variant="secondary"
            about={item.name}
            target={reportTarget(item, project)}
          />
        </li>
      ))}
    </ul>
  );
}
