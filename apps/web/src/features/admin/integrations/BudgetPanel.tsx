import type { BudgetUsage } from '@nexus/shared';
import { Card, CardTitle, Table, TBody, Td, Th, THead, Tr } from '../../../components/ui';
import { Dash, Row, When } from './format';

const WINDOW_LABEL: Record<string, string> = {
  '1h': 'Last hour',
  '24h': 'Last 24 hours',
  '30d': 'Last 30 days',
};

const number = new Intl.NumberFormat('en-GB');

/** A count as the API sent it; "—" for one it did not send (an older API), never 0. */
const Count = ({ value }: { value: number | undefined }) =>
  value === undefined ? <Dash why="Not reported" /> : <>{number.format(value)}</>;

/**
 * Calls and credits Nexus recorded in `integration.api_call`, per window, as stored. The caps are the
 * worker's (the share and its ceiling), so no percentage is worked out here: the share is shown next
 * to the numbers and the newest rate-limit headers are shown as the source sent them. Calls are split
 * as the API counts them: bulk reads, asset list, DATOMS events calls (D21-03g) and DATOMS sites calls (D21-06h),
 * which add up to "Calls"; events and sites calls have their own request limits, so no share of anything is worked
 * out for them either.
 */
export function BudgetPanel({ budget }: { budget: BudgetUsage }) {
  const rl = budget.latestRateLimit;
  return (
    <Card aria-labelledby="budget-title" className="min-w-0">
      <CardTitle id="budget-title">DATOMS call budget</CardTitle>
      {/* Phones: one card per window (docs/11: tables become card lists); from md up the table. */}
      <ul aria-label="Calls and credits per window" className="flex flex-col gap-2 md:hidden">
        {budget.windows.map((w) => (
          <li key={w.window} className="rounded-md border border-border p-3 text-sm">
            <p className="font-medium">{WINDOW_LABEL[w.window] ?? w.window}</p>
            <dl className="mt-1 grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-0.5">
              {(
                [
                  ['Calls', w.calls],
                  ['Bulk reads', w.bulkCalls],
                  ['Asset list', w.listCalls],
                  ['Events calls', w.eventCalls],
                  ['Sites calls', w.siteCalls],
                  ['Credits', w.credits],
                  ['Errors', w.errors],
                  ['Rate limited (429)', w.rateLimited],
                ] as const
              ).map(([label, value]) => (
                <div key={label} className="col-span-2 grid grid-cols-subgrid">
                  <dt className="text-fg-muted">{label}</dt>
                  <dd className="text-right tabular-nums">
                    <Count value={value} />
                  </dd>
                </div>
              ))}
            </dl>
          </li>
        ))}
      </ul>
      <div className="hidden md:block">
        <Table label="Calls and credits per window">
          <THead>
            <Tr>
              <Th>Window</Th>
              <Th className="text-right">Calls</Th>
              <Th className="text-right">Bulk reads</Th>
              <Th className="text-right">Asset list</Th>
              <Th className="text-right">Events calls</Th>
              <Th className="text-right">Sites calls</Th>
              <Th className="text-right">Credits</Th>
              <Th className="text-right">Errors</Th>
              <Th className="text-right">Rate limited (429)</Th>
            </Tr>
          </THead>
          <TBody>
            {budget.windows.map((w) => (
              <Tr key={w.window}>
                <Td className="font-medium">{WINDOW_LABEL[w.window] ?? w.window}</Td>
                <Td className="text-right tabular-nums">{number.format(w.calls)}</Td>
                <Td className="text-right tabular-nums">{number.format(w.bulkCalls)}</Td>
                <Td className="text-right tabular-nums">{number.format(w.listCalls)}</Td>
                <Td className="text-right tabular-nums">{number.format(w.eventCalls)}</Td>
                <Td className="text-right tabular-nums">
                  <Count value={w.siteCalls} />
                </Td>
                <Td className="text-right tabular-nums">{number.format(w.credits)}</Td>
                <Td className="text-right tabular-nums">{number.format(w.errors)}</Td>
                <Td className="text-right tabular-nums">{number.format(w.rateLimited)}</Td>
              </Tr>
            ))}
          </TBody>
        </Table>
      </div>
      <dl className="mt-3">
        <Row label="Configured share">
          {budget.configuredShare === null ? (
            <Dash why="No budget share setting" />
          ) : (
            <>
              {budget.configuredShare}
              <span className="block text-xs text-fg-muted">
                The setting <code>budget.max_share</code>. The worker applies the lower of this and
                its own ceiling, which is not visible here.
              </span>
            </>
          )}
        </Row>
        <Row label="Last call">
          <When iso={budget.lastCallAt} why="No call recorded in the last 30 days" />
        </Row>
        <Row label="Rate limit, newest call">
          {rl ? (
            <>
              <span>
                {rl.endpoint}: limit {rl.limit ?? '—'}, remaining {rl.remaining ?? '—'}, reset{' '}
                {rl.reset ?? '—'}
                {rl.unit ? `, unit ${rl.unit}` : ''}
              </span>
              <span className="block text-xs text-fg-muted">
                as the source sent it, at <When iso={rl.at} />
              </span>
            </>
          ) : (
            <Dash why="No call recorded" />
          )}
        </Row>
      </dl>
    </Card>
  );
}
