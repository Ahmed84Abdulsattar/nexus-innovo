import { Slot } from '@radix-ui/react-slot';
import {
  useCallback,
  useId,
  useLayoutEffect,
  useRef,
  type ButtonHTMLAttributes,
  type MouseEvent,
  type Ref,
  type RefObject,
} from 'react';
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
  /** What the button says while busy ("Signing in…"). The button keeps the width of its widest label. */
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

/**
 * A busy or success label that only holds its width: out of the flow, invisible, its words in CSS content (so they
 * are neither page text nor part of the button's name). `useReservedWidth` reads it.
 */
function Reserve({ label }: { label: string }) {
  return (
    <span
      aria-hidden="true"
      data-reserve=""
      className="pointer-events-none invisible absolute top-0 left-0 inline-flex items-center gap-2 whitespace-nowrap"
    >
      <span className="size-4 shrink-0" />
      <span className="reserve-label" data-label={label} />
    </span>
  );
}

/**
 * Keeps a button at the width of its widest label, so it does not jump when "Download CSV" turns into "Preparing
 * the CSV…" and back. The label itself stays plain text in the button (its name, and what tests find).
 */
function useReservedWidth(active: boolean, settled: boolean) {
  const ref = useRef<HTMLButtonElement | null>(null);
  const natural = useRef(0);
  useLayoutEffect(() => {
    const button = ref.current;
    if (!button) return;
    if (!active) {
      if (button.style.minWidth) button.style.minWidth = '';
      return;
    }
    const style = getComputedStyle(button);
    const chrome = ['paddingLeft', 'paddingRight', 'borderLeftWidth', 'borderRightWidth']
      .map((key) => parseFloat(style[key as 'paddingLeft']) || 0)
      .reduce((a, b) => a + b, 0);
    if (settled) {
      button.style.minWidth = '';
      natural.current = button.offsetWidth;
    }
    let width = settled ? 0 : natural.current;
    for (const reserve of button.querySelectorAll<HTMLElement>('[data-reserve]')) {
      width = Math.max(width, reserve.offsetWidth + chrome);
    }
    button.style.minWidth = width > 0 ? `${Math.ceil(width)}px` : '';
  });
  return ref;
}

/** Both refs get the element. */
function useMergedRef<T>(a: RefObject<T | null>, b: Ref<T> | undefined) {
  return useCallback(
    (node: T | null) => {
      a.current = node;
      if (typeof b === 'function') b(node);
      else if (b) (b as RefObject<T | null>).current = node;
    },
    [a, b],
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
  const stateful = !asChild && (busyLabel !== undefined || successLabel !== undefined || isBusy);
  const shown = state === 'success' && successLabel === undefined ? 'idle' : state;

  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    // One piece of work at a time: a click while busy (or while blocked) does nothing.
    if (blocked) {
      event.preventDefault();
      return;
    }
    onClick?.(event);
  };

  const widthRef = useReservedWidth(stateful, shown === 'idle' || shown === 'error');
  const mergedRef = useMergedRef(widthRef, ref);

  const content = stateful ? (
    <>
      {shown === 'busy' ? <Spinner /> : shown === 'success' ? <CheckIcon /> : null}
      {shown === 'busy' ? (busyLabel ?? children) : shown === 'success' ? successLabel : children}
      {busyLabel !== undefined && shown !== 'busy' ? <Reserve label={busyLabel} /> : null}
      {successLabel !== undefined && shown !== 'success' ? <Reserve label={successLabel} /> : null}
    </>
  ) : (
    children
  );

  const button = (
    <Comp
      ref={asChild ? ref : mergedRef}
      type={asChild ? undefined : type}
      data-status={stateful ? shown : undefined}
      aria-busy={isBusy || undefined}
      {...props}
      aria-disabled={blocked || props['aria-disabled'] || undefined}
      aria-describedby={
        disabledReason !== undefined
          ? cn(props['aria-describedby'], reasonId)
          : props['aria-describedby']
      }
      onClick={handleClick}
      className={cn(
        'inline-flex min-h-11 min-w-11 items-center justify-center gap-2 rounded-md border px-4 text-sm font-medium',
        'transition-[background-color,border-color,color,box-shadow,opacity] duration-150 ease-out-quart',
        'active:not-aria-disabled:not-disabled:opacity-85',
        'disabled:cursor-not-allowed disabled:opacity-60',
        disabledReason !== undefined && 'aria-disabled:cursor-not-allowed aria-disabled:opacity-60',
        stateful && 'relative',
        isBusy && 'cursor-progress',
        variants[variant],
        // Busy: the design system's busy primary; the other variants fade a little.
        isBusy &&
          (variant === 'primary' ? 'bg-primary-busy! hover:bg-primary-busy!' : 'opacity-75'),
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
