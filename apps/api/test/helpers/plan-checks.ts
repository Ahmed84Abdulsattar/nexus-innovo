/**
 * Checks on the text of `EXPLAIN (ANALYZE, BUFFERS)` (one string per line, as PostgreSQL returns it). They read what
 * the statement did, not how long it took, so they give the same answer on a busy machine. Used by
 * `events-perf.test.ts`; tested on recorded plans in `plan-checks.test.ts`.
 */

/**
 * The shared buffers (8 kB pages, hit + read) of the whole statement: the first `Buffers:` line, which belongs to the
 * top node. `null` when the plan has no such line (EXPLAIN without BUFFERS, or a statement that touched no page).
 */
export function sharedBuffers(plan: readonly string[]): number | null {
  for (const line of plan) {
    const m = /Buffers: shared(?: hit=(\d+))?(?: read=(\d+))?/.exec(line);
    if (m !== null) return Number(m[1] ?? 0) + Number(m[2] ?? 0);
  }
  return null;
}

/** Where a plan node starts on its line: the column of its `->`, or 0 for the top node. -1 for a detail line. */
function nodeIndent(line: string): number {
  const arrow = line.indexOf('->');
  if (arrow >= 0) return arrow;
  return /^\s*\S.*\((cost=|actual |never executed)/.test(line) ? 0 : -1;
}

const loopsOf = (line: string): number => Number(/loops=(\d+)/.exec(line)?.[1] ?? 0);

/** A join node: what is under it runs once per row of its other side, so the walk up from a scan stops there. */
const isJoin = (line: string): boolean =>
  /(Nested Loop|Hash|Merge)( \w+)* Join\b|Nested Loop\b/.test(line);

/**
 * The `Materialize` above the node on line `i` that was read more than once (`loops` > 1), or undefined: the node ran
 * once, but its copy is walked again for every row of something else. It is looked for from the node up to the first
 * join, through the nodes in between (a Sort, a Subquery Scan, a Result and so on; a `SubPlan n` label is not a node).
 */
function rereadCopyAbove(plan: readonly string[], i: number): string | undefined {
  let indent = nodeIndent(plan[i] as string);
  for (let j = i - 1; j >= 0; j--) {
    const above = plan[j] as string;
    const at = nodeIndent(above);
    if (at < 0 || at >= indent) continue;
    // `above` is the parent of the node the walk is on.
    if (isJoin(above)) return undefined;
    if (/Materialize/.test(above) && loopsOf(above) > 1) return above.trim();
    indent = at;
  }
  return undefined;
}

/**
 * The plan lines that read all of `core.asset_project_period` once per row of something else:
 *  - a `Seq Scan on asset_project_period` that ran more than once (`loops` > 1), or
 *  - a `Materialize` above such a scan that was read more than once (`rereadCopyAbove`).
 * Either way the cost is (rows left) x (periods), so it grows with the number of assets. An empty list is a good plan.
 */
export function repeatedPeriodScans(plan: readonly string[]): string[] {
  const found: string[] = [];
  plan.forEach((line, i) => {
    if (!/Seq Scan on asset_project_period\b/.test(line)) return;
    if (loopsOf(line) > 1) {
      found.push(line.trim());
      return;
    }
    const copy = rereadCopyAbove(plan, i);
    if (copy !== undefined) found.push(copy);
  });
  return found;
}

/**
 * The plan lines that read all of `core.project` once per row of something else:
 *  - a `Seq Scan on project` with `loops` > 1: the planner joined the projects last, by a nested loop without the
 *    primary key, one scan for every event that was left, also for events the caller never sees (P1-PERF-20K:
 *    0.085 ms a scan on 510 projects, 172 ms for 2,060 unread events of a retired project); or
 *  - a `Materialize` above such a scan that was read more than once: what a SubPlan that is NOT hashed looks like
 *    (`SubPlan n` -> `Materialize (loops=N)` -> `Seq Scan on project (loops=1)`), one walk of the copy per row.
 * The event statements no longer join `core.project` to filter (event-scope.ts, `inLiveProject`), so an empty list
 * is expected.
 *
 * Not counted: the scan that fills a hashed SubPlan (`inLiveProject` itself). Every scan node that uses the filter
 * builds its own hash, so on the partitioned `events.event` the scan runs once per partition read (`loops=2` for two
 * months), never once per row.
 */
export function repeatedProjectScans(plan: readonly string[]): string[] {
  const found: string[] = [];
  plan.forEach((line, i) => {
    if (!/Seq Scan on project\b/.test(line)) return;
    if (loopsOf(line) > 1) {
      const subPlan = /^\s*(SubPlan \d+)\s*$/.exec(plan[i - 1] ?? '')?.[1];
      const fillsHash =
        subPlan !== undefined && plan.some((l) => l.includes(`(hashed ${subPlan})`));
      if (!fillsHash) found.push(line.trim());
      return;
    }
    const copy = rereadCopyAbove(plan, i);
    if (copy !== undefined) found.push(copy);
  });
  return found;
}
