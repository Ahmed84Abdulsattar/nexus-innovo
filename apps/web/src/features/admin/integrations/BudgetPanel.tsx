import type { BudgetUsage } from '@nexus/shared';
import { Card, CardTitle, Table, TBody, Td, Th, THead, Tr } from '../../../components/ui';
import { Dash, Row, When } from './format';

const WINDOW_LABEL: Record<string, string> = {
  '1h': 'Last hour',
  '24h': 'Last 24 hours',
  '30d': 'Last 30 days',
};

const number = new Intl.NumberFormat('en-GB');

/**
 * Calls and credits Nexus recorded in `integration.api_call`, per window, as stored. The caps are the
 * worker's (the share and its ceiling), so no percentage is worked out here: the share is shown next
 * to the numbers and the newest rate-limit headers are shown as the source sent them.
 */
export function BudgetPanel({ budget }: { budget: BudgetUsage }) {
  const rl = budget.latestRateLimit;
  return (
    <Card aria-labelledby="budget-title" className="min-w-0">
      <CardTitle id="budget-title">DATOMS call budget</CardTitle>
      <Table label="Calls and credits per window">
        <THead>
          <Tr>
            <Th>Window</Th>
            <Th className="text-right">Calls</Th>
            <Th className="text-right">Bulk reads</Th>
            <Th className="text-right">Asset list</Th>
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
              <Td className="text-right tabular-nums">{number.format(w.credits)}</Td>
              <Td className="text-right tabular-nums">{number.format(w.errors)}</Td>
              <Td className="text-right tabular-nums">{number.format(w.rateLimited)}</Td>
            </Tr>
          ))}
        </TBody>
      </Table>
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
