import * as Dialog from '@radix-ui/react-dialog';
import { useRef, type ReactNode } from 'react';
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
  /** Shown inside the dialog (for example a refused change), so it stays open until it is understood. */
  error?: ReactNode;
  /** Where the focus goes after closing, when not back to the opener: move it and call `event.preventDefault()`. */
  onCloseAutoFocus?: (event: Event) => void;
};

/**
 * Confirmation for a destructive change. Focus starts on Cancel (the safe choice), Esc closes,
 * and a failure is shown in the dialog instead of closing it. After closing, the focus goes back to what had it when
 * the dialog opened (Radix only does that for its own Trigger, which a dialog opened by state does not have). When that
 * is gone, it goes to the dialog or drawer still open behind this one, else to the page; never to `<body>`.
 */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  onConfirm,
  pending = false,
  error,
  onCloseAutoFocus,
}: ConfirmDialogProps) {
  const opener = useRef<Element | null>(null);
  return (
    <Dialog.Root open={open} onOpenChange={(next) => (pending ? undefined : onOpenChange(next))}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[60] bg-brand-slate/60" />
        <Dialog.Content
          role="alertdialog"
          onOpenAutoFocus={(event) => {
            opener.current = document.activeElement;
            event.preventDefault();
            (event.currentTarget as HTMLElement | null)
              ?.querySelector<HTMLElement>('[data-cancel]')
              ?.focus();
          }}
          onCloseAutoFocus={(event) => {
            onCloseAutoFocus?.(event);
            if (event.defaultPrevented) return;
            event.preventDefault();
            returnFocus(opener.current);
          }}
          className="fixed top-1/2 left-1/2 z-[70] max-h-[90dvh] w-[calc(100vw-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-lg border border-border border-t-4 border-t-accent bg-surface-raised p-5 text-fg shadow-overlay [overflow-wrap:anywhere]"
        >
          <Dialog.Title className="text-lg font-semibold tracking-tight">{title}</Dialog.Title>
          <Dialog.Description asChild>
            <div className="mt-2 text-sm text-fg-muted">{description}</div>
          </Dialog.Description>
          {error ? <div className="mt-3">{error}</div> : null}
          <div className="mt-5 flex flex-wrap justify-end gap-2">
            <Dialog.Close asChild>
              <Button variant="secondary" data-cancel disabled={pending}>
                Cancel
              </Button>
            </Dialog.Close>
            <Button onClick={onConfirm} disabled={pending}>
              {pending ? 'Working…' : confirmLabel}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
