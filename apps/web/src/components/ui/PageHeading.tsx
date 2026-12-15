import { type ReactNode } from 'react';
import { cn } from './cn';

/**
 * Page title block: a small label above the h1, an optional line of context and optional actions.
 * Text comes from the page (props); this component holds no copy.
 */
export function PageHeading({
  title,
  eyebrow,
  description,
  below,
  actions,
  className,
}: {
  title: string;
  eyebrow?: string;
  description?: ReactNode;
  /** Under the description, still beside the actions. May hold block elements (the description is one paragraph). */
  below?: ReactNode;
  actions?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('flex flex-wrap items-end justify-between gap-3', className)}>
      <div className="min-w-0">
        {eyebrow ? (
          <p className="mb-1 flex items-center gap-2 text-xs font-medium tracking-[0.18em] text-fg-muted uppercase">
            <span aria-hidden="true" className="size-2 rounded-full bg-accent" />
            {eyebrow}
          </p>
        ) : null}
        {/* A long DATOMS name wraps anywhere rather than widen the page (S7-06). */}
        <h1 className="text-2xl font-semibold tracking-tight [overflow-wrap:anywhere] md:text-3xl">
          {title}
        </h1>
        {description ? (
          <p className="mt-1 max-w-prose text-sm text-fg-muted">{description}</p>
        ) : null}
        {below}
      </div>
      {actions ? <div className="flex flex-wrap gap-2">{actions}</div> : null}
    </div>
  );
}
