import * as Dialog from '@radix-ui/react-dialog';
import { cleanDataIssueText } from '@nexus/shared';
import { useContext, useEffect, useRef, useState } from 'react';
import { useUpdateDataIssue, type DataIssueItem } from '../../api/queries';
import { useAccess } from '../../auth';
import { ErrorState } from '../../components/feedback';
import { Button, ConfirmDialog } from '../../components/ui';
import { returnFocus } from '../../lib/return-focus';
import { PlainTextField } from './components/PlainTextField';
import { Person } from './components/ReceivedReport';
import { Resolution } from './components/ReportParts';
import { UserText } from './components/UserText';
import { NoteDraftsContext, noteSubject } from './drafts';
import { describeRecipientError } from './errors';
import { storedLength, textProblem } from './text';

interface DialogProps {
  item: DataIssueItem;
  /** Focus goes back here. */
  opener: HTMLElement;
  onClose: () => void;
  /** The API's answer: the report as it is now, whoever changed it. */
  onAnswer: (item: DataIssueItem) => void;
}

/**
 * Resolves one report, with an optional note. The typed note is never lost: it stays in the box on every error and is
 * kept as a draft (for the same person and report, in memory only; Q150) until it is stored.
 *
 * Two people at once: the API keeps the first resolution and answers the second with it, unchanged (docs/10). The
 * dialog then says who resolved it, shows their note and says that this one was not saved.
 */
export function ResolveReportDialog({ item, opener, onClose, onAnswer }: DialogProps) {
  const { userId } = useAccess();
  const drafts = useContext(NoteDraftsContext);
  const [draft] = useState(() => drafts.draftOf(userId, noteSubject(item.id)));
  const [note, setNote] = useState(draft.read);
  const [theirs, setTheirs] = useState<DataIssueItem>();
  const update = useUpdateDataIssue();
  const sending = useRef(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const answer = useRef<HTMLParagraphElement>(null);

  const failure = update.isError ? describeRecipientError(update.error, 'resolve') : undefined;
  // An empty box means no note; anything else must be a text the API takes.
  const problem = storedLength(note) === 0 ? undefined : textProblem(note);
  const shownProblem = problem ?? failure?.noteError;

  useEffect(() => {
    if (failure?.noteError) field.current?.focus();
  }, [failure?.noteError]);
  useEffect(() => {
    if (theirs) answer.current?.focus();
  }, [theirs]);

  const submit = async () => {
    // A ref, not state: two clicks in one frame must still send once.
    if (sending.current) return;
    if (problem) {
      field.current?.focus();
      return;
    }
    const sent = cleanDataIssueText(note) || null;
    sending.current = true;
    try {
      const now = await update.mutateAsync({
        id: item.id,
        status: 'resolved',
        ...(sent === null ? {} : { note: sent }),
      });
      onAnswer(now);
      // Ours only when it carries this person and this note (also after "Try again" on a first try that was stored).
      if (now.resolvedBy?.id === userId && now.resolutionNote === sent) {
        draft.write('');
        onClose();
      } else {
        setTheirs(now);
      }
    } catch {
      // `update.error` is on screen; the note stays in the box and in the draft.
    } finally {
      sending.current = false;
    }
  };

  const busy = update.isPending;
  return (
    <Dialog.Root open onOpenChange={(next) => (next || busy ? undefined : onClose())}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[60] bg-brand-slate/60" />
        <Dialog.Content
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            field.current?.focus();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            returnFocus(opener);
          }}
          className="fixed top-1/2 left-1/2 z-[70] max-h-[90dvh] w-[calc(100vw-2rem)] max-w-lg -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-lg border border-t-4 border-border border-t-accent bg-surface-raised p-5 text-fg shadow-overlay"
        >
          <Dialog.Title className="text-lg font-semibold tracking-tight">
            {theirs ? 'Already resolved' : 'Mark resolved'}
          </Dialog.Title>
          {theirs ? (
            <>
              <Dialog.Description asChild>
                <p ref={answer} tabIndex={-1} className="mt-2 text-sm outline-none">
                  This report was already resolved, and that resolution stays.
                  {note.trim() === '' ? ' You changed nothing.' : ' Your note was not saved.'}
                </p>
              </Dialog.Description>
              <Resolution
                at={theirs.resolvedAt}
                by={theirs.resolvedBy ? <Person person={theirs.resolvedBy} /> : null}
                note={theirs.resolutionNote}
                className="mt-4"
              />
              {note.trim() === '' ? null : (
                <div className="mt-4">
                  <p className="text-xs text-fg-muted">Your note, not saved</p>
                  <UserText text={note} className="text-sm" />
                </div>
              )}
              <div className="mt-5 flex justify-end">
                <Dialog.Close asChild>
                  <Button>Close</Button>
                </Dialog.Close>
              </div>
            </>
          ) : (
            <form
              noValidate
              onSubmit={(event) => {
                event.preventDefault();
                void submit();
              }}
            >
              <Dialog.Description className="mt-2 text-sm text-fg-muted">
                This closes the report for everyone who receives it. It changes no data. You can add
                a note: the person who sent the report sees it, without your name. Do not include
                personal information.
              </Dialog.Description>
              <div className="mt-4 rounded-md border border-border bg-surface px-3 py-2">
                <p className="text-xs text-fg-muted">Report</p>
                <UserText text={item.description} clamp className="text-sm" />
              </div>
              <PlainTextField
                ref={field}
                label="Note (optional)"
                className="mt-4"
                value={note}
                // What is sent is what is in the box.
                readOnly={busy}
                problem={shownProblem}
                onChange={(next) => {
                  setNote(next);
                  draft.write(next);
                  if (update.isError) update.reset();
                }}
              />
              {failure ? (
                <div className="mt-3">
                  <ErrorState error={failure.view} />
                  {note === '' ? null : (
                    <p className="mt-1 text-xs text-fg-muted">Your note is kept.</p>
                  )}
                </div>
              ) : null}
              <div className="mt-5 flex flex-wrap justify-end gap-2">
                <Dialog.Close asChild>
                  <Button variant="secondary">Cancel</Button>
                </Dialog.Close>
                {/* aria-disabled, not disabled: a disabled button would drop the keyboard focus. */}
                <Button
                  type="submit"
                  aria-disabled={busy || undefined}
                  className="aria-disabled:cursor-wait aria-disabled:opacity-60"
                >
                  {busy ? 'Saving…' : 'Mark resolved'}
                </Button>
              </div>
            </form>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** Opens a resolved report again, after a confirmation that shows the resolution this removes. */
export function ReopenReportDialog({ item, opener, onClose, onAnswer }: DialogProps) {
  const update = useUpdateDataIssue();
  return (
    <ConfirmDialog
      open
      onOpenChange={(next) => (next ? undefined : onClose())}
      onCloseAutoFocus={(event) => {
        event.preventDefault();
        returnFocus(opener);
      }}
      title="Reopen this report?"
      description={
        <>
          <p>
            The report is open again and this resolution is removed, with its note. It stays read
            for everyone who has read it. No data changes.
          </p>
          <Resolution
            at={item.resolvedAt}
            by={item.resolvedBy ? <Person person={item.resolvedBy} /> : null}
            note={item.resolutionNote}
            className="mt-3 text-fg"
          />
        </>
      }
      confirmLabel="Reopen"
      pending={update.isPending}
      error={
        update.isError ? (
          <ErrorState error={describeRecipientError(update.error, 'reopen').view} />
        ) : undefined
      }
      onConfirm={() =>
        update.mutate(
          { id: item.id, status: 'open' },
          {
            onSuccess: (now) => {
              onAnswer(now);
              onClose();
            },
          },
        )
      }
    />
  );
}
