import type { AxeResults } from 'axe-core';

/**
 * The axe violations as readable lines: the rule, the element and axe's own message (for colour
 * contrast it names both colours and the ratio). `toEqual([])` on it fails with what to fix, not
 * only the rule id.
 */
export function axeSummary(results: AxeResults): string[] {
  return results.violations.flatMap((v) =>
    v.nodes.map((n) => {
      const message = [...n.any, ...n.all, ...n.none].map((c) => c.message).join('; ');
      return `${v.id}: ${n.target.join(' ')} ${message}`;
    }),
  );
}
