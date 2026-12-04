import { type ReactNode } from 'react';
import { Button } from '../../../components/ui';
import type { ExplorerErrorView } from '../errors';

/**
 * A refused chart or export: our explanation first, then what the API said (its `code`, `detail` and
 * field errors) as plain text, and the reference to quote. Never rendered as HTML.
 */
export function ExplorerError({
  view,
  onRetry,
  retrying = false,
  action,
}: {
  view: ExplorerErrorView;
  onRetry?: () => void;
  retrying?: boolean;
  action?: ReactNode;
}) {
  const retry = onRetry && !['forbidden', 'not-found', 'invalid'].includes(view.kind);
  return (
    <div
      role="alert"
      data-state="error"
      className="rounded-lg border border-l-4 border-border border-l-error bg-surface-raised p-4 text-sm shadow-card"
    >
      <p className="font-semibold">{view.title}</p>
      <p className="mt-1">{view.message}</p>
      {view.code ? <p className="mt-1 text-fg-muted">Code: {view.code}</p> : null}
      {view.problemDetail ? <p className="mt-1 text-fg-muted">{view.problemDetail}</p> : null}
      {view.fieldErrors ? (
        <ul className="mt-1 list-disc pl-5 text-fg-muted">
          {view.fieldErrors.map((text) => (
            <li key={text}>{text}</li>
          ))}
        </ul>
      ) : null}
      {view.correlationId ? (
        <p className="mt-1 text-xs text-fg-muted">Reference: {view.correlationId}</p>
      ) : null}
      {retry || action ? (
        <div className="mt-3 flex flex-wrap gap-2">
          {retry ? (
            <Button variant="secondary" onClick={onRetry} disabled={retrying}>
              {retrying ? 'Retrying…' : 'Try again'}
            </Button>
          ) : null}
          {action}
        </div>
      ) : null}
    </div>
  );
}
