import { Link } from 'react-router';
import type { IntegrationHealth } from '@nexus/shared';
import { Card, CardTitle } from '../../../components/ui';
import { words } from './format';

/**
 * Open link to-dos by kind. Each count links to the linking screen (S3-05, `/admin/linking`), which is
 * a placeholder until that task lands; the kind goes in the query so the screen can open on it.
 */
export function LinkTodoPanel({ items }: { items: IntegrationHealth['linkTodos'] }) {
  return (
    <Card aria-labelledby="todo-title" className="min-w-0">
      <CardTitle id="todo-title">Items waiting to be linked</CardTitle>
      <ul aria-label="Open link to-dos by kind" className="flex flex-col gap-2">
        {items.map((item) => (
          <li key={item.entityType}>
            <Link
              to={`/admin/linking?kind=${encodeURIComponent(item.entityType)}`}
              className="flex min-h-11 items-center justify-between gap-3 rounded-md border border-border px-3 text-sm hover:bg-surface"
            >
              <span>
                {words(item.entityType)}
                <span className="sr-only">: </span>
              </span>
              <span className="font-semibold tabular-nums">{item.open} open</span>
            </Link>
          </li>
        ))}
      </ul>
    </Card>
  );
}
