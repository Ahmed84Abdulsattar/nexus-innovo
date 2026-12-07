import type { EventRuleParam } from '../../../api/queries';
import { formatReported } from '../../../lib/format-reported';
import { Missing } from './EventParts';

/** A reported value or threshold: numbers through `lib/format-reported` (a 0 stays 0), text as sent. */
function Scalar({ value }: { value: EventRuleParam['value'] }) {
  return value === null || value === '' ? <Missing /> : <>{formatReported(value)}</>;
}

function ParamName({ param }: { param: EventRuleParam }) {
  return (
    <>
      <span className="font-medium">{param.displayName ?? param.param}</span>
      {param.displayName ? (
        <span className="block text-xs text-fg-muted">
          <span className="sr-only">Key </span>
          {param.param}
        </span>
      ) : null}
    </>
  );
}

const cell = 'px-2 py-1.5 align-top [overflow-wrap:anywhere]';

/**
 * The rule parameters of one event exactly as DATOMS reported them (ADR 0015 section 6): the
 * parameter (the asset's own display name for the key, else the raw key), the value, the operator
 * as text, the threshold (DATOMS's own rule threshold; Nexus sets none) and the event's unit. Every
 * missing value is "—". `list` is the narrow form for phones and side panels.
 */
export function RuleParamsTable({
  params,
  label,
  list = false,
}: {
  params: readonly EventRuleParam[];
  label: string;
  list?: boolean;
}) {
  if (params.length === 0) return <p className="text-xs text-fg-muted">No rule parameters</p>;
  if (list) {
    return (
      <ul aria-label={label} className="flex flex-col gap-2">
        {params.map((param, index) => (
          <li
            key={`${param.param}-${index}`}
            className="rounded-md border border-border p-2 text-sm"
          >
            <ParamName param={param} />
            <dl className="mt-1 grid grid-cols-[5.5rem_minmax(0,1fr)] gap-x-2 text-xs">
              <dt className="text-fg-muted">Value</dt>
              <dd className="[overflow-wrap:anywhere]">
                <Scalar value={param.value} />
              </dd>
              <dt className="text-fg-muted">Operator</dt>
              <dd className="[overflow-wrap:anywhere]">
                {param.operator === null || param.operator === '' ? <Missing /> : param.operator}
              </dd>
              <dt className="text-fg-muted">Threshold</dt>
              <dd className="[overflow-wrap:anywhere]">
                <Scalar value={param.threshold} />
              </dd>
              <dt className="text-fg-muted">Unit</dt>
              <dd className="[overflow-wrap:anywhere]">
                {param.unit === null || param.unit === '' ? <Missing /> : param.unit}
              </dd>
            </dl>
          </li>
        ))}
      </ul>
    );
  }
  return (
    <table aria-label={label} className="w-full border-collapse text-left text-xs">
      <thead className="text-fg-muted">
        <tr>
          <th scope="col" className={`${cell} font-medium`}>
            Parameter
          </th>
          <th scope="col" className={`${cell} font-medium`}>
            Value
          </th>
          <th scope="col" className={`${cell} font-medium`}>
            Operator
          </th>
          <th scope="col" className={`${cell} font-medium`}>
            Threshold
          </th>
          <th scope="col" className={`${cell} font-medium`}>
            Unit
          </th>
        </tr>
      </thead>
      <tbody>
        {params.map((param, index) => (
          <tr key={`${param.param}-${index}`} className="border-t border-border">
            <td className={cell}>
              <ParamName param={param} />
            </td>
            <td className={cell}>
              <Scalar value={param.value} />
            </td>
            <td className={cell}>
              {param.operator === null || param.operator === '' ? <Missing /> : param.operator}
            </td>
            <td className={cell}>
              <Scalar value={param.threshold} />
            </td>
            <td className={cell}>
              {param.unit === null || param.unit === '' ? <Missing /> : param.unit}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
