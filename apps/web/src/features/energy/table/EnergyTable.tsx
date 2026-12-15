import type { EnergySummary } from '@nexus/shared';
import { useId, useMemo, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { describeError } from '../../../api/errors';
import { stoppedEarly, type useEnergyAssets, type useProjectAssets } from '../../../api/queries';
import { useLayoutMode } from '../../../app/layout';
import { ReportedValue } from '../../../components/data/ReportedValue';
import { ValuesAsOf } from '../../../components/data/ValuesAsOf';
import { EmptyState, ErrorState, LoadingState } from '../../../components/feedback';
import { Button, Table, TBody, Td, Th, THead, Tr } from '../../../components/ui';
import { cn } from '../../../components/ui/cn';
import { Freshness } from '../../../components/data/Freshness';
import { Missing } from '../../../components/data/Missing';
import { StatusTag } from '../../../components/data/StatusTag';
import { energyReadingTime, ReportDataIssueButton, useCanReport } from '../../data-issues';
import { formatCount, formatDubai, NO_STATUS_LABEL } from '../format';
import {
  buildRows,
  columnsByType,
  DEFAULT_PARAMS,
  filterRows,
  groupRows,
  NONE_PARAM,
  pageRows,
  readParams,
  sortRows,
  statusLabel,
  withKnownValues,
  writeParams,
  type EnergyRow,
  type ParamColumn,
  type SortKey,
  type TableParams,
} from './model';

const assetPath = (id: string) => `/assets/${encodeURIComponent(id)}`;

/** A cell: the value as reported with the API's unit (shared formatting, never rounded to 0). */
function ValueCell({ row, column }: { row: EnergyRow; column: ParamColumn }) {
  const value = row.values.get(column.key);
  // The packet did not carry it: "—", never 0; its time is in "Last data" (docs/11 rule 3).
  if (!value) return <Missing srLabel="Not in the last packet" />;
  return (
    <ReportedValue value={value.value} unit={value.unit} displayFormat={value.displayFormat} />
  );
}

function StatusSince({ value }: { value: string | null | undefined }) {
  if (value === undefined) {
    return (
      <>
        <span aria-hidden="true">…</span>
        <span className="sr-only">Loading</span>
      </>
    );
  }
  const when = formatDubai(value);
  return when === null ? (
    <Missing />
  ) : (
    <time dateTime={new Date(value as string).toISOString()}>{when}</time>
  );
}

function AssetLink({ row }: { row: EnergyRow }) {
  return (
    <div className="min-w-0">
      <Link
        to={assetPath(row.asset.assetId)}
        className="inline-flex min-h-11 items-center font-semibold underline-offset-2 [overflow-wrap:anywhere] hover:underline"
      >
        {row.asset.name}
      </Link>
      <p className="text-xs text-fg-muted">DATOMS ID {row.asset.externalId}</p>
    </div>
  );
}

/** The open project as a data issue report names it. */
type ReportProject = { id: string; name: string };

function ReportRow({
  row,
  project,
  label,
}: {
  row: EnergyRow;
  project: ReportProject;
  label: 'icon' | 'text';
}) {
  return (
    <ReportDataIssueButton
      label={label}
      variant={label === 'icon' ? 'ghost' : 'secondary'}
      className={label === 'icon' ? '' : 'mt-3'}
      about={row.asset.name}
      target={{
        context: 'energy',
        project,
        asset: { id: row.asset.assetId, name: row.asset.name },
        dataFrom: energyReadingTime(row.asset),
      }}
    />
  );
}

const BASE_COLUMNS: { sort: SortKey; label: string; hint?: string }[] = [
  { sort: 'status', label: 'DATOMS status' },
  { sort: 'statusSince', label: 'Status since', hint: 'observed by Nexus' },
  { sort: 'lastData', label: 'Last data' },
];

function SortHeader({
  sort,
  label,
  hint,
  params,
  onSort,
  className,
}: {
  sort: SortKey;
  label: string;
  hint?: string | undefined;
  params: TableParams;
  onSort: (sort: SortKey) => void;
  className?: string;
}) {
  const active = params.sort === sort;
  const direction = active ? (params.desc ? 'descending' : 'ascending') : 'none';
  return (
    <Th aria-sort={direction} className={cn('px-2 py-1 align-bottom', className)}>
      <button
        type="button"
        onClick={() => onSort(sort)}
        className="inline-flex min-h-11 items-center gap-1 rounded-md px-2 text-left tracking-wide uppercase hover:text-fg"
      >
        <span>
          {label}
          {hint ? <span className="block text-[0.65rem] normal-case">{hint}</span> : null}
        </span>
        <span aria-hidden="true" className={active ? 'text-fg' : 'opacity-40'}>
          {active ? (params.desc ? '▼' : '▲') : '↕'}
        </span>
        <span className="sr-only">
          {active
            ? `, sorted ${direction}. Activate to sort ${params.desc ? 'ascending' : 'descending'}.`
            : ', activate to sort'}
        </span>
      </button>
    </Th>
  );
}

function GroupTable({
  name,
  rows,
  columns,
  params,
  onSort,
  project,
}: {
  name: string;
  rows: EnergyRow[];
  columns: ParamColumn[];
  params: TableParams;
  onSort: (sort: SortKey) => void;
  project: ReportProject;
}) {
  // No empty column (docs/11 rule 8): the last one exists only for those who may report.
  const canReport = useCanReport();
  return (
    <Table label={`${name} energy assets`} className="whitespace-nowrap">
      <THead>
        <tr>
          <SortHeader
            sort="name"
            label="Name"
            params={params}
            onSort={onSort}
            className="sticky left-0 z-10 bg-surface"
          />
          {BASE_COLUMNS.map((column) => (
            <SortHeader key={column.sort} {...column} params={params} onSort={onSort} />
          ))}
          {columns.map((column) => (
            <SortHeader
              key={column.key}
              sort={`v:${column.key}`}
              label={column.label}
              params={params}
              onSort={onSort}
              className="text-right"
            />
          ))}
          {canReport ? (
            <Th className="px-2">
              <span className="sr-only">Actions</span>
            </Th>
          ) : null}
        </tr>
      </THead>
      <TBody>
        {rows.map((row) => (
          <Tr key={row.asset.assetId}>
            <Td className="sticky left-0 z-10 max-w-64 min-w-48 bg-surface-raised py-1 whitespace-normal">
              <AssetLink row={row} />
            </Td>
            <Td>
              <StatusTag
                sourceValue={row.asset.statusSourceValue}
                display={row.asset.statusDisplay}
              />
            </Td>
            <Td>
              <StatusSince value={row.statusSince} />
            </Td>
            <Td>
              <Freshness
                lastPacketAt={row.asset.ts}
                stale={row.asset.stale}
                offline={row.asset.offline}
              />
              <ValuesAsOf
                ts={row.asset.ts}
                valuesTs={row.asset.valuesTs}
                format={formatDubai}
                className="block max-w-56 whitespace-normal"
              />
            </Td>
            {columns.map((column) => (
              <Td key={column.key} className="text-right tabular-nums">
                <ValueCell row={row} column={column} />
              </Td>
            ))}
            {canReport ? (
              <Td className="px-2 py-1 text-right">
                <ReportRow row={row} project={project} label="icon" />
              </Td>
            ) : null}
          </Tr>
        ))}
      </TBody>
    </Table>
  );
}

function GroupCards({
  rows,
  columns,
  project,
}: {
  rows: EnergyRow[];
  columns: ParamColumn[];
  project: ReportProject;
}) {
  return (
    <ul className="flex flex-col gap-2">
      {rows.map((row) => (
        <li
          key={row.asset.assetId}
          className="min-w-0 rounded-lg border border-border bg-surface-raised p-3 shadow-card"
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <AssetLink row={row} />
            <StatusTag
              sourceValue={row.asset.statusSourceValue}
              display={row.asset.statusDisplay}
            />
          </div>
          <dl className="mt-2 grid grid-cols-[minmax(7rem,1fr)_minmax(0,auto)] gap-x-3 gap-y-1 text-sm">
            <div className="col-span-2 grid grid-cols-subgrid">
              <dt className="text-fg-muted">Status since (observed by Nexus)</dt>
              <dd className="text-right">
                <StatusSince value={row.statusSince} />
              </dd>
            </div>
            <div className="col-span-2 grid grid-cols-subgrid">
              <dt className="text-fg-muted">Last data</dt>
              <dd className="text-right">
                <Freshness
                  lastPacketAt={row.asset.ts}
                  stale={row.asset.stale}
                  offline={row.asset.offline}
                />
                <ValuesAsOf
                  ts={row.asset.ts}
                  valuesTs={row.asset.valuesTs}
                  format={formatDubai}
                  className="block"
                />
              </dd>
            </div>
            {columns.map((column) => (
              <div key={column.key} className="col-span-2 grid grid-cols-subgrid">
                <dt className="min-w-0 text-fg-muted [overflow-wrap:anywhere]">{column.label}</dt>
                <dd className="text-right font-medium tabular-nums">
                  <ValueCell row={row} column={column} />
                </dd>
              </div>
            ))}
          </dl>
          <ReportRow row={row} project={project} label="text" />
        </li>
      ))}
    </ul>
  );
}

const selectClass =
  'block min-h-11 w-full rounded-md border border-border-strong bg-surface-raised px-3 text-sm text-fg';

function Field({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  return (
    <div className="min-w-0 flex-1 sm:max-w-64">
      <label htmlFor={id} className="mb-1 block text-xs font-medium text-fg-muted">
        {label}
      </label>
      {children}
    </div>
  );
}

/**
 * The energy equipment table (S5-07, R-31): one row per energy asset with its DATOMS status, status
 * since, last data and one column per approved energy parameter its type reported, each value exactly
 * as reported with the unit the API sent. Rows are grouped by type; search, the type and status
 * filters, the sort and the page are kept in the URL. Phones get cards. Rows link to the device card.
 */
export function EnergyTable({
  project,
  summary,
  energy,
  listed,
  accessLost = false,
}: {
  project: ReportProject;
  summary: EnergySummary | undefined;
  /** The page's `useEnergyAssets` query (one per page, shared with the trends). */
  energy: ReturnType<typeof useEnergyAssets>;
  /** The page's `useProjectAssets` query: "Status since" and type names (not in energy/assets). */
  listed: ReturnType<typeof useProjectAssets>;
  /** A 403 or 404 from any of the page's lists (summary, energy assets, asset list). */
  accessLost?: boolean;
}) {
  const ids = useId();
  const phone = useLayoutMode() === 'mobile';
  const [search, setSearch] = useSearchParams();
  const asked = readParams(search);

  const update = (patch: Partial<TableParams>) =>
    setSearch((previous) => writeParams(previous, { ...readParams(previous), page: 1, ...patch }), {
      replace: true,
    });

  const assets = useMemo(
    () => energy.data?.pages.flatMap((page) => page.items) ?? [],
    [energy.data],
  );
  const listedLoaded = listed.isSuccess && !listed.hasNextPage;
  const rows = useMemo(() => {
    const typeNames = new Map<string, string>();
    for (const type of summary?.equipment.byType ?? []) {
      if (type.assetType && type.displayName) typeNames.set(type.assetType, type.displayName);
    }
    const since = new Map<
      string,
      { statusSourceValue: string | null; statusSince: string | null }
    >();
    for (const item of listed.data?.pages.flatMap((page) => page.items) ?? []) {
      since.set(item.id, item);
      if (item.assetType && item.assetTypeName && !typeNames.has(item.assetType)) {
        typeNames.set(item.assetType, item.assetTypeName);
      }
    }
    return buildRows(assets, typeNames, since, listedLoaded);
  }, [assets, summary, listed.data, listedLoaded]);
  const columns = useMemo(() => columnsByType(rows), [rows]);
  const typeOptions = useMemo(() => {
    const seen = new Map<string, string>();
    for (const row of sortRows(rows, 'name', false)) {
      if (!seen.has(row.typeKey)) seen.set(row.typeKey, row.typeName);
    }
    return [...seen].map(([key, name]) => ({ value: key === '' ? NONE_PARAM : key, name }));
  }, [rows]);
  const statusOptions = useMemo(() => {
    const labels = new Set(rows.map((row) => statusLabel(row.asset)));
    return [...labels]
      .sort((a, b) => a.localeCompare(b))
      .map((label) => ({ value: label === NO_STATUS_LABEL ? NONE_PARAM : label, label }));
  }, [rows]);
  // A URL value that matches nothing loaded (an old or edited link) falls back to the default: an
  // unknown type or status shows all rows (as the selects do), an unknown `v:<key>` sorts by name.
  const known = useMemo(
    () => ({
      types: new Set(typeOptions.map((option) => option.value)),
      statuses: new Set(statusOptions.map((option) => option.value)),
      parameters: new Set([...columns.values()].flat().map((column) => column.key)),
    }),
    [typeOptions, statusOptions, columns],
  );
  const params = withKnownValues(asked, known);
  const { type, status, q, sort, desc } = params;
  const onSort = (next: SortKey) =>
    update({ sort: next, desc: params.sort === next ? !params.desc : false });
  const sorted = useMemo(
    () => sortRows(filterRows(rows, { ...DEFAULT_PARAMS, type, status, q }), sort, desc),
    [rows, type, status, q, sort, desc],
  );
  const slice = pageRows(sorted, params.page);
  const groupTotals = useMemo(() => {
    const totals = new Map<string, number>();
    for (const row of sorted) totals.set(row.typeKey, (totals.get(row.typeKey) ?? 0) + 1);
    return totals;
  }, [sorted]);

  const sortOptions = useMemo(() => {
    const seen = new Map<string, string>();
    for (const group of groupRows(sorted)) {
      for (const column of columns.get(group.typeKey) ?? []) {
        if (!seen.has(column.key)) seen.set(column.key, column.label);
      }
    }
    return [
      { value: 'name', label: 'Name' },
      ...BASE_COLUMNS.map((column) => ({ value: column.sort, label: column.label })),
      ...[...seen].map(([key, label]) => ({ value: `v:${key}`, label })),
    ];
  }, [sorted, columns]);

  // Access that ended (403, 404) shows the error, never the rows loaded before it.
  const denied =
    energy.isError && ['forbidden', 'not-found'].includes(describeError(energy.error).kind);
  if (energy.isPending) return <LoadingState label="Loading energy assets" />;
  if (energy.isError && (!energy.isFetchNextPageError || denied)) {
    return (
      <ErrorState
        error={energy.error}
        retrying={energy.isFetching}
        onRetry={() => void energy.refetch()}
      />
    );
  }
  // Access ended through another list (for example a 403 on the summary): the rows loaded before
  // are not shown. The list that failed shows the error itself.
  if (accessLost) {
    return (
      <p role="status" className="text-sm text-fg-muted">
        The energy assets are hidden because your access to this project changed.
      </p>
    );
  }
  if (energy.hasNextPage && !energy.isFetchNextPageError) {
    const expected = summary?.equipment.total;
    return (
      <LoadingState
        label={`Loading energy assets: ${formatCount(assets.length)}${
          expected === undefined ? '' : ` of ${formatCount(expected)}`
        }`}
      />
    );
  }
  if (rows.length === 0) {
    return (
      <EmptyState
        title="No energy assets yet"
        message="No energy equipment is assigned to this project, or DATOMS has not reported any."
      />
    );
  }

  const filtered = params.type !== '' || params.status !== '' || params.q !== '';
  const clear = () =>
    update({ type: DEFAULT_PARAMS.type, status: DEFAULT_PARAMS.status, q: DEFAULT_PARAMS.q });

  return (
    <div className="flex flex-col gap-4">
      {energy.isFetchNextPageError ? (
        <div
          role="alert"
          className="rounded-md border border-l-4 border-border border-l-error p-3 text-sm"
        >
          Only the first {formatCount(assets.length)} energy assets could be loaded, so sorting and
          filtering cover those only.{' '}
          <Button variant="secondary" onClick={() => void energy.fetchNextPage()}>
            Load the rest
          </Button>
        </div>
      ) : null}
      {stoppedEarly(energy.data, energy.hasNextPage) ? (
        <p role="status" className="text-sm">
          Only the first {formatCount(assets.length)} energy assets are loaded (the page stops at
          that many), so sorting and filtering cover those only.
        </p>
      ) : null}
      {listed.isError ? (
        <p role="status" className="text-sm text-fg-muted">
          "Status since" could not be loaded.{' '}
          <Button variant="ghost" onClick={() => void listed.refetch()}>
            Try again
          </Button>
        </p>
      ) : null}
      <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-end">
        <Field id={`${ids}-q`} label="Search by name or DATOMS ID">
          <input
            id={`${ids}-q`}
            type="search"
            value={params.q}
            maxLength={100}
            autoComplete="off"
            onChange={(event) => update({ q: event.target.value })}
            className={`${selectClass} placeholder:text-fg-muted`}
            placeholder="Search"
          />
        </Field>
        <Field id={`${ids}-type`} label="Type">
          <select
            id={`${ids}-type`}
            value={params.type}
            onChange={(event) => update({ type: event.target.value })}
            className={selectClass}
          >
            <option value="">All types</option>
            {typeOptions.map((option) => (
              <option key={option.value} value={option.value}>
                {option.name}
              </option>
            ))}
          </select>
        </Field>
        <Field id={`${ids}-status`} label="DATOMS status">
          <select
            id={`${ids}-status`}
            value={params.status}
            onChange={(event) => update({ status: event.target.value })}
            className={selectClass}
          >
            <option value="">All statuses</option>
            {statusOptions.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </Field>
        {phone ? (
          <div className="flex items-end gap-2">
            <Field id={`${ids}-sort`} label="Sort by">
              <select
                id={`${ids}-sort`}
                value={params.sort}
                onChange={(event) => update({ sort: event.target.value as SortKey, desc: false })}
                className={selectClass}
              >
                {sortOptions.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </Field>
            <Button
              variant="secondary"
              aria-pressed={params.desc}
              onClick={() => update({ desc: !params.desc })}
            >
              {params.desc ? 'Descending' : 'Ascending'}
            </Button>
          </div>
        ) : null}
        {filtered ? (
          <Button variant="ghost" onClick={clear}>
            Clear filters
          </Button>
        ) : null}
      </div>
      <p className="text-sm text-fg-muted" aria-live="polite">
        {slice.total === 0
          ? `No energy assets match (of ${formatCount(rows.length)}).`
          : `${formatCount(slice.total)} of ${formatCount(rows.length)} energy assets · rows ${formatCount(slice.first)}–${formatCount(slice.last)}`}
      </p>
      {slice.total === 0 ? (
        <EmptyState
          title="No energy assets match"
          message="Change the search or the filters."
          action={
            <Button variant="secondary" onClick={clear}>
              Clear filters
            </Button>
          }
        />
      ) : (
        groupRows(slice.rows).map((group) => {
          const groupColumns = columns.get(group.typeKey) ?? [];
          return (
            <section
              key={group.typeKey}
              aria-labelledby={`${ids}-g-${group.typeKey}`}
              className="min-w-0"
            >
              <h3 id={`${ids}-g-${group.typeKey}`} className="mb-2 text-base font-semibold">
                {group.typeName}{' '}
                <span className="text-sm font-normal text-fg-muted">
                  ({formatCount(groupTotals.get(group.typeKey) ?? group.rows.length)})
                </span>
              </h3>
              {phone ? (
                <GroupCards rows={group.rows} columns={groupColumns} project={project} />
              ) : (
                <GroupTable
                  name={group.typeName}
                  rows={group.rows}
                  columns={groupColumns}
                  params={params}
                  onSort={onSort}
                  project={project}
                />
              )}
            </section>
          );
        })
      )}
      {slice.pages > 1 ? (
        <nav aria-label="Energy table pages" className="flex flex-wrap items-center gap-2">
          <Button
            variant="secondary"
            disabled={slice.page <= 1}
            onClick={() => update({ page: slice.page - 1 })}
          >
            Previous
          </Button>
          <span className="text-sm text-fg-muted">
            Page {slice.page} of {slice.pages}
          </span>
          <Button
            variant="secondary"
            disabled={slice.page >= slice.pages}
            onClick={() => update({ page: slice.page + 1 })}
          >
            Next
          </Button>
        </nav>
      ) : null}
      <p className="text-xs text-fg-muted">
        Values are the approved energy values of each asset&apos;s last data packet, exactly as
        reported, at the time shown in Last data. "—" means the packet did not carry that value.
      </p>
    </div>
  );
}
