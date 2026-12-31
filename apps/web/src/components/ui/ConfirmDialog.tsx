import * as Dialog from '@radix-ui/react-dialog';
import { useEffect, useRef, type FocusEvent, type ReactNode } from 'react';
import { returnFocus } from '../../lib/return-focus';
import { Button } from './Button';

export type ConfirmDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  /** What will happen, in plain words. */
  description: ReactNode;
  confirmLabel: string;
  onConfirm: () => void;
  pending?: boolean;
  /** What the dialog said is out of date, so it must not be confirmed any more. Only Cancel still works. */
  blocked?: boolean;
  /** Shown inside the dialog (for example a refused change), so it stays open until it is understood. */
  error?: ReactNode;
  /** Where the focus goes after closing, when not back to the opener: move it and call `event.preventDefault()`. */
  onCloseAutoFocus?: (event: Event) => void;
};

/**
 * A field or link that gets the focus stops above the button row (two lines of buttons at most). On the fields and not as
 * `scroll-padding` of the dialog: that would also scroll the text when the focus moves to the buttons themselves.
 */
const CLEAR_OF_BUTTONS = '[&_:is(a,button,input,select,textarea)]:scroll-mb-36';
/**
 * When Tab goes round from the last button, Radix moves the focus without scrolling, so the first field would stay out of
 * view. Not for a mouse press: the text would move away between press and release.
 */
const bringIntoView = ({ target }: FocusEvent<HTMLElement>) => {
  if (target.scrollIntoView && target.matches(':focus-visible')) {
    target.scrollIntoView({ block: 'nearest' });
  }
};
const WAITING = 'aria-disabled:cursor-wait aria-disabled:opacity-60';

/**
 * Confirmation for a destructive change. It opens at its top, with the focus on Cancel (the safe choice) in a row that
 * stays in view at the bottom; Esc closes, and a failure is shown in the dialog (and scrolled into view) instead of
 * closing it. While it waits, the buttons are `aria-disabled` and not `disabled`, which would drop the focus. After
 * closing, the focus goes back to what had it when the dialog opened (Radix only does that for its own Trigger, which a
 * dialog opened by state does not have). When that is gone, it goes to the dialog or drawer still open behind this one,
 * else to the page; never to `<body>`.
 */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  onConfirm,
  pending = false,
  blocked = false,
  error,
  onCloseAutoFocus,
}: ConfirmDialogProps) {
  const opener = useRef<Element | null>(null);
  const errorBox = useRef<HTMLDivElement>(null);
  const hasError = Boolean(error);
  // The button row is always in view, so a person at the top of a long text would not see the refusal at its end.
  useEffect(() => {
    if (hasError) errorBox.current?.scrollIntoView?.({ block: 'nearest' });
  }, [hasError]);
  /** The button was pressed and `pending` has not arrived yet (a mutation reports it one task later). */
  const pressed = useRef(false);
  useEffect(() => {
    pressed.current = false;
  }, [open, pending, hasError]);
  const confirm = () => {
    if (pending || blocked || pressed.current) return;
    pressed.current = true;
    setTimeout(() => (pressed.current = false), 300);
    onConfirm();
  };
  return (
    <Dialog.Root open={open} onOpenChange={(next) => (pending ? undefined : onOpenChange(next))}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[60] bg-brand-slate/60 motion-safe:animate-fade-in" />
        <Dialog.Content
          role="alertdialog"
          onOpenAutoFocus={(event) => {
            opener.current = document.activeElement;
            event.preventDefault();
            (event.currentTarget as HTMLElement | null)
              ?.querySelector<HTMLElement>('[data-cancel]')
              ?.focus({ preventScroll: true });
          }}
          onCloseAutoFocus={(event) => {
            onCloseAutoFocus?.(event);
            if (event.defaultPrevented) return;
            event.preventDefault();
            returnFocus(opener.current);
          }}
          className="fixed top-1/2 left-1/2 z-[70] max-h-[90dvh] w-[calc(100vw-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-lg border border-border border-t-4 border-t-accent bg-surface-raised px-5 pt-5 text-fg shadow-overlay [overflow-wrap:anywhere] motion-safe:animate-fade-in"
        >
          <Dialog.Title className="text-lg font-semibold tracking-tight">{title}</Dialog.Title>
          <Dialog.Description asChild>
            <div
              onFocus={bringIntoView}
              className={`mt-2 text-sm text-fg-muted ${CLEAR_OF_BUTTONS}`}
            >
              {description}
            </div>
          </Dialog.Description>
          {error ? (
            <div
              ref={errorBox}
              onFocus={bringIntoView}
              className={`mt-3 scroll-mb-36 ${CLEAR_OF_BUTTONS}`}
            >
              {error}
            </div>
          ) : null}
          <div className="sticky bottom-0 -mx-5 mt-5 flex flex-wrap justify-end gap-2 border-t border-border bg-surface-raised px-5 pt-3 pb-5">
            <Dialog.Close asChild>
              {/* While it waits, Dialog.Root above ignores the close. */}
              <Button
                variant="secondary"
                data-cancel
                aria-disabled={pending || undefined}
                className={WAITING}
              >
                Cancel
              </Button>
            </Dialog.Close>
            <Button
              onClick={confirm}
              busy={pending}
              busyLabel="Working…"
              aria-disabled={pending || blocked || undefined}
              className={
                pending ? WAITING : 'aria-disabled:cursor-not-allowed aria-disabled:opacity-60'
              }
            >
              {confirmLabel}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
