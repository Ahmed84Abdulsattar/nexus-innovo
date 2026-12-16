import * as Dialog from '@radix-ui/react-dialog';
import { type ReactNode } from 'react';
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
  /** Where focus goes on closing. By default Radix gives it back to what had it before. */
  onCloseAutoFocus?: (event: Event) => void;
};

/**
 * Confirmation for a destructive change. Focus starts on Cancel (the safe choice), Esc closes,
 * and a failure is shown in the dialog instead of closing it.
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
  return (
    <Dialog.Root open={open} onOpenChange={(next) => (pending ? undefined : onOpenChange(next))}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[60] bg-brand-slate/60" />
        <Dialog.Content
          role="alertdialog"
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            (event.currentTarget as HTMLElement | null)
              ?.querySelector<HTMLElement>('[data-cancel]')
              ?.focus();
          }}
          {...(onCloseAutoFocus ? { onCloseAutoFocus } : {})}
          className="fixed top-1/2 left-1/2 z-[70] max-h-[90dvh] w-[calc(100vw-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-lg border border-border border-t-4 border-t-accent bg-surface-raised p-5 text-fg shadow-overlay"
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
