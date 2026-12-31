import { Slot } from '@radix-ui/react-slot';
import { useId, type ButtonHTMLAttributes, type MouseEvent, type Ref } from 'react';
import { cn } from './cn';
import { CheckIcon, Spinner } from './Spinner';
import { type BusyStatus } from './useBusyAction';

export type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'primary' | 'secondary' | 'ghost';
  /** Render the child element (for example a router Link) with button styling. */
  asChild?: boolean;
  ref?: Ref<HTMLButtonElement>;
  /**
   * The state of slow work the button started (`useBusyAction`). `busy`: a spinner and `busyLabel`, `aria-busy`,
   * `aria-disabled` (not `disabled`, which would drop the focus) and clicks are ignored. `success`: a check and
   * `successLabel` for a moment. `error` and `idle`: the label, ready again (the error is shown by the screen).
   */
  status?: BusyStatus;
  /** Shorthand for `status="busy"`, for work tracked elsewhere (a query's `isFetching`, a mutation's `isPending`). */
  busy?: boolean;
  /**
   * What the button says while busy ("Signing in…"). The button keeps the width of its widest label: all its labels
   * share one grid cell, the ones not shown invisible.
   */
  busyLabel?: string;
  /** What it says for a moment after success ("Saved"). Without it, the button goes straight back to its label. */
  successLabel?: string;
  /**
   * Why the button cannot be used now, shown in words under it and tied to it with `aria-describedby`. The button
   * stays focusable (`aria-disabled`) and ignores clicks, so the reason can be found by keyboard too.
   */
  disabledReason?: string;
};

const variants = {
  primary:
    'bg-primary text-primary-fg border-transparent shadow-card hover:bg-primary-hover active:bg-primary-press',
  secondary: 'bg-surface-raised text-fg border-border-strong shadow-card hover:bg-surface',
  ghost: 'bg-transparent text-fg border-transparent hover:bg-surface',
} as const;

/** Every label of a stateful button shares one grid cell: the cell is as wide as the widest, so it never jumps. */
const STACK = 'col-start-1 row-start-1 inline-flex items-center justify-center gap-2';

/**
 * A label that only holds its width (the busy or success label while another one shows): in the same grid cell,
 * invisible, its words in CSS content, so they are neither page text nor part of the button's name. `withIcon`
 * keeps the room of the spinner or the check next to it.
 */
function Reserve({ label, withIcon }: { label: string; withIcon: boolean }) {
  return (
    <span
      aria-hidden="true"
      data-reserve=""
      className={cn(STACK, 'pointer-events-none invisible whitespace-nowrap')}
    >
      {withIcon ? <span className="size-4 shrink-0" /> : null}
      <span className="reserve-label" data-label={label} />
    </span>
  );
}

export function Button({
  variant = 'primary',
  asChild,
  className,
  type = 'button',
  status,
  busy,
  busyLabel,
  successLabel,
  disabledReason,
  children,
  onClick,
  ref,
  ...props
}: ButtonProps) {
  const Comp = asChild ? Slot : 'button';
  const reasonId = useId();
  const state: BusyStatus = busy ? 'busy' : (status ?? 'idle');
  const isBusy = state === 'busy';
  const blocked = isBusy || disabledReason !== undefined;
  // Passing `busy` or `status` at all (even false or idle) makes the button keep room for its spinner and its other
  // labels from the first render, so it does not grow when the work starts.
  const stateful =
    !asChild &&
    (busy !== undefined ||
      status !== undefined ||
      busyLabel !== undefined ||
      successLabel !== undefined);
  const shown = state === 'success' && successLabel === undefined ? 'idle' : state;

  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    // One piece of work at a time: a click while busy (or while blocked) does nothing.
    if (blocked) {
      event.preventDefault();
      return;
    }
    onClick?.(event);
  };

  const label =
    shown === 'busy' ? (busyLabel ?? children) : shown === 'success' ? successLabel : children;
  // The labels not shown now, as reserves: the idle label only when it is plain text (it is the button's name).
  const reserves: { key: string; text: string; withIcon: boolean }[] = [];
  if (stateful) {
    if (shown !== 'idle' && shown !== 'error' && typeof children === 'string') {
      reserves.push({ key: 'idle', text: children, withIcon: false });
    }
    if (shown !== 'busy') {
      const text = busyLabel ?? (typeof children === 'string' ? children : undefined);
      if (text !== undefined) reserves.push({ key: 'busy', text, withIcon: true });
    }
    if (successLabel !== undefined && shown !== 'success') {
      reserves.push({ key: 'success', text: successLabel, withIcon: true });
    }
  }

  const content = stateful ? (
    <>
      <span data-label-shown="" className={STACK}>
        {shown === 'busy' ? <Spinner /> : shown === 'success' ? <CheckIcon /> : null}
        {label}
      </span>
      {reserves.map((r) => (
        <Reserve key={r.key} label={r.text} withIcon={r.withIcon} />
      ))}
    </>
  ) : (
    children
  );

  const button = (
    <Comp
      ref={ref}
      type={asChild ? undefined : type}
      data-status={stateful ? shown : undefined}
      aria-busy={isBusy || undefined}
      {...props}
      aria-disabled={blocked || props['aria-disabled'] || undefined}
      aria-describedby={
        disabledReason !== undefined
          ? [props['aria-describedby'], reasonId].filter(Boolean).join(' ')
          : props['aria-describedby']
      }
      onClick={handleClick}
      className={cn(
        'min-h-11 min-w-11 items-center justify-center rounded-md border px-4 text-sm font-medium',
        // A stateful button stacks its labels in one grid cell (CSS only, no measuring).
        stateful ? 'inline-grid' : 'inline-flex gap-2',
        'transition-[background-color,border-color,color,box-shadow,opacity] duration-150 ease-out-quart',
        'active:not-aria-disabled:not-disabled:opacity-85',
        'disabled:cursor-not-allowed disabled:opacity-60',
        disabledReason !== undefined && 'aria-disabled:cursor-not-allowed aria-disabled:opacity-60',
        isBusy && 'cursor-progress',
        variants[variant],
        // Busy: the design system's busy primary with the strong light sweep behind the label (sheet 11); the other
        // variants fade a little.
        isBusy &&
          (variant === 'primary'
            ? 'sweep-busy relative bg-primary-busy! hover:bg-primary-busy!'
            : 'opacity-75'),
        className,
      )}
    >
      {content}
    </Comp>
  );

  if (disabledReason === undefined) return button;
  return (
    <span className="inline-flex max-w-full flex-col items-start gap-1">
      {button}
      <span id={reasonId} className="text-xs text-fg-muted">
        {disabledReason}
      </span>
    </span>
  );
}
