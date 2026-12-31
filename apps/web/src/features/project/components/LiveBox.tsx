import { useId, useState, type ReactNode } from 'react';
import { FOCUS_RING, REFRESH_FOCUS_TARGET } from '../../../components/feedback';
import { cn } from '../../../components/ui/cn';

/**
 * An info box of the project page (Box 2 equipment, Box 3 energy). The title and the headline are
 * always visible. On a phone the details fold behind a 44 px button (the "tiles collapse" rule of
 * docs/11, as on the portfolio); from `md` up they are always open. The footer carries the freshness.
 */
export function LiveBox({
  title,
  headline,
  footer,
  notice,
  action,
  children,
  className,
}: {
  title: string;
  headline: ReactNode;
  footer: ReactNode;
  /** Shown under the footer on every size, e.g. the `RefreshFailedNote` of a failed refresh. */
  notice?: ReactNode;
  /** A button in the header, next to "Details". */
  action?: ReactNode;
  children?: ReactNode;
  className?: string;
}) {
  const bodyId = useId();
  const [open, setOpen] = useState(false);
  return (
    <section
      aria-label={title}
      // Focus lands here when "Try again" of a failed refresh succeeds and its note goes away.
      {...REFRESH_FOCUS_TARGET}
      className={cn(
        'min-w-0 rounded-lg border border-border border-t-4 border-t-accent bg-surface-raised p-4 text-fg shadow-card',
        FOCUS_RING,
        className,
      )}
    >
      <div className="flex items-start justify-between gap-2">
        <h2 className="title-tick text-xs font-medium tracking-wide text-fg-muted uppercase">
          {title}
        </h2>
        <div className="-mt-2 -mr-2 flex shrink-0 items-center">
          {action}
          {children ? (
            <button
              type="button"
              aria-expanded={open}
              aria-controls={bodyId}
              onClick={() => setOpen((value) => !value)}
              className="inline-flex min-h-11 items-center rounded-md px-3 text-xs font-medium text-fg-muted hover:text-fg md:hidden"
            >
              {open ? 'Hide details' : 'Details'}
            </button>
          ) : null}
        </div>
      </div>
      <div className="my-1 text-2xl font-semibold tracking-tight">{headline}</div>
      {children ? (
        <div id={bodyId} className={cn('mt-3', open ? '' : 'max-md:hidden')}>
          {children}
        </div>
      ) : null}
      <p className="mt-3 text-xs text-fg-muted">{footer}</p>
      {notice ? <div className="mt-2">{notice}</div> : null}
    </section>
  );
}
