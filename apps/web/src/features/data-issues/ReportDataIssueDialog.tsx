import * as Dialog from '@radix-ui/react-dialog';
import {
  DATA_ISSUE_DATA_RANGE_MAX_DAYS,
  DATA_ISSUE_TEXT_MAX_CHARS,
  DATA_ISSUE_TEXT_RAW_FACTOR,
  cleanDataIssueText,
  dataIssueTextLength,
  dataIssueTextSchema,
  HISTORY_MIN_TIME,
} from '@nexus/shared';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { useSendDataIssue } from '../../api/queries';
import { Missing } from '../../components/data/Missing';
import { ReportedValue } from '../../components/data/ReportedValue';
import { ErrorState } from '../../components/feedback';
import { Button } from '../../components/ui';
import { cn } from '../../components/ui/cn';
import { formatDubaiFull } from '../../lib/format-dubai';
import type { Draft } from './drafts';
import { describeReportError, type ReportErrorView } from './errors';
import { contextLabel, MY_REPORTS_PATH, REPORT_HINT, REPORT_LABEL } from './labels';
import { reportFields, type ReportFields, type ReportTarget } from './report';

const numbers = new Intl.NumberFormat('en-AE');
const descriptionSchema = dataIssueTextSchema();

/** The same report with no time (Q141). */
const omitTime = ({ dataFrom: _from, dataTo: _to, ...about }: ReportFields): ReportFields => about;

/** Said when the API would refuse the time on the page (`reportFields`). */
const TIME_LEFT_OUT = `The time on the page is not sent: a report can only name a time from ${new Date(HISTORY_MIN_TIME).getUTCFullYear()} to now, and a range of at most ${DATA_ISSUE_DATA_RANGE_MAX_DAYS} days. You can write it in the description.`;

/** The first problem of a typed text, in the API's own words; undefined when the API would take it. */
const textProblem = (text: string): string | undefined =>
  descriptionSchema.safeParse(text).error?.issues[0]?.message;

/**
 * Characters as the API stores and counts them (cleaned, NFC, code points). Null for a text so long that the API
 * refuses it before cleaning; it is not cleaned here either.
 */
const storedLength = (text: string): number | null =>
  text.length > DATA_ISSUE_TEXT_RAW_FACTOR * DATA_ISSUE_TEXT_MAX_CHARS
    ? null
    : dataIssueTextLength(cleanDataIssueText(text));

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-x-3 py-1.5">
      <dt className="text-fg-muted">{label}</dt>
      <dd className="min-w-0 [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}

/** Something that is sent by its id: when this screen has no name for it, the dialog says so in words. */
const name = (text: string | null) =>
  text ? (
    <bdi>{text}</bdi>
  ) : (
    <Missing srLabel="">
      <span className="ml-1">Name not known</span>
    </Missing>
  );

const when = (iso: string) => <time dateTime={iso}>{formatDubaiFull(iso) ?? iso}</time>;

/** The time or range of the page, as the dialog writes it. */
const timeOf = ({ dataFrom, dataTo }: ReportTarget): ReactNode =>
  dataFrom ? (
    <>
      {when(dataFrom)}
      {dataTo ? <> to {when(dataTo)}</> : null}
    </>
  ) : null;

/** "What will be sent": every field of the request except the description, read-only (plan DI-05 step 1). */
function WhatIsSent({
  target,
  noTime,
}: {
  target: ReportTarget;
  /** Why the time on the page is not sent; undefined when it is, or when there is none. */
  noTime: ReactNode;
}) {
  const { parameter } = target;
  return (
    <dl className="divide-y divide-border">
      <Row label="Project">{name(target.project.name)}</Row>
      <Row label="Asset">
        {target.asset ? name(target.asset.name) : <Missing srLabel="None named" />}
      </Row>
      <Row label="Parameter">
        {parameter ? (
          <bdi>
            {parameter.displayName ?? (
              <code className="font-mono text-xs [overflow-wrap:anywhere]">{parameter.key}</code>
            )}
          </bdi>
        ) : (
          <Missing srLabel="None named" />
        )}
      </Row>
      <Row label="Time (Dubai)">
        {target.dataFrom && !noTime ? timeOf(target) : <Missing srLabel="None" />}
        {noTime ? <span className="mt-1 block text-xs text-fg-muted">{noTime}</span> : null}
      </Row>
      <Row label="Sent from">{contextLabel(target.context)}</Row>
    </dl>
  );
}

/**
 * The dialog (plan DI-05 step 1; ADR 0016). It names what will be sent, shows the value as the page shows it (for
 * reference; no value is sent) and takes a description. Whatever goes wrong, the typed text stays in the box; it is
 * also kept as a draft if the dialog closes before the report is stored.
 */
export function ReportDataIssueDialog({
  target,
  opener,
  draft,
  onClose,
}: {
  target: ReportTarget;
  /** Focus goes back here. */
  opener: HTMLElement;
  draft: Draft;
  onClose: () => void;
}) {
  const ids = useId();
  const [text, setText] = useState(draft.read);
  const [asked, setAsked] = useState(false);
  const [sent, setSent] = useState(false);
  const send = useSendDataIssue();
  const sending = useRef(false);
  // Q141: the user chose to send without the time, after the API answered 404 to the report with it.
  const [withoutTime, setWithoutTime] = useState(false);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const sendButton = useRef<HTMLButtonElement>(null);
  const done = useRef<HTMLParagraphElement>(null);

  // Decided once, when the dialog opens: the clock moves on, but what was said is what is sent (QA B4).
  const [{ fields: aboutPage, timeLeftOut }] = useState(() => reportFields(target));
  // Kept on screen until the next answer, so nothing moves under the pointer of a double press.
  const [failure, setFailure] = useState<ReportErrorView & { attempt: number }>();
  const attempts = useRef(0);
  const length = storedLength(text);
  const problem = textProblem(text);
  // "Must not be empty." only after Send was pressed; too long or too many lines at once.
  const shownProblem =
    (length !== 0 || asked ? problem : undefined) ??
    // The API's answer is about the text that was sent; it goes when the text changes.
    failure?.descriptionError;

  useEffect(() => {
    if (sent) done.current?.focus();
  }, [sent]);
  useEffect(() => {
    if (failure?.descriptionError) textarea.current?.focus();
  }, [failure]);

  const submit = async (leaveOutTime = withoutTime) => {
    // A ref, not state: two clicks in one frame must still send once.
    if (sending.current) return;
    setAsked(true);
    const parsed = descriptionSchema.safeParse(text);
    if (!parsed.success) {
      textarea.current?.focus();
      return;
    }
    sending.current = true;
    if (leaveOutTime && !withoutTime) {
      setWithoutTime(true);
      // "Send without the time" goes away with the next answer; the keyboard stays in the dialog.
      sendButton.current?.focus();
    }
    const fields = leaveOutTime ? omitTime(aboutPage) : aboutPage;
    try {
      await send.mutateAsync({ ...fields, description: parsed.data });
      // Also when the dialog was closed meanwhile: stored text is no longer a draft. Other text typed since is (QA B1).
      if (draft.read() === text) draft.write('');
      setSent(true);
    } catch (error) {
      // The text stays in the box and in the draft.
      attempts.current += 1;
      setFailure({
        ...describeReportError(error, fields.dataFrom !== undefined),
        attempt: attempts.current,
      });
    } finally {
      sending.current = false;
    }
  };

  const busy = send.isPending;
  const countId = `${ids}-count`;
  const problemId = `${ids}-problem`;

  return (
    <Dialog.Root open onOpenChange={(next) => (next ? undefined : onClose())}>
      <Dialog.Portal>
        {/* Above the asset panel's bottom sheet, like ConfirmDialog. */}
        <Dialog.Overlay className="fixed inset-0 z-[60] bg-brand-slate/60" />
        <Dialog.Content
          data-report-dialog=""
          onInteractOutside={(event) => {
            // The dialog gets smaller once the report is sent: the second click of a double press must not close it.
            if (busy || sent) event.preventDefault();
          }}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            textarea.current?.focus();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (opener.isConnected) {
              opener.focus();
              return;
            }
            // A refresh took the row or panel away: the page keeps the keyboard, not <body>.
            const main = document.querySelector<HTMLElement>('main');
            main?.setAttribute('tabindex', '-1');
            main?.focus({ preventScroll: true });
          }}
          className="fixed top-1/2 left-1/2 z-[70] max-h-[90dvh] w-[calc(100vw-2rem)] max-w-lg -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-lg border border-t-4 border-border border-t-accent bg-surface-raised p-5 text-fg shadow-overlay"
        >
          <Dialog.Title className="text-lg font-semibold tracking-tight">
            {REPORT_LABEL}
          </Dialog.Title>
          {sent ? (
            <>
              <Dialog.Description asChild>
                <p ref={done} tabIndex={-1} className="mt-3 text-sm outline-none">
                  {withoutTime ? 'Sent without the time.' : 'Sent.'} You can follow it in{' '}
                  <Link
                    to={MY_REPORTS_PATH}
                    onClick={onClose}
                    className="inline-flex min-h-11 items-center font-semibold underline underline-offset-2"
                  >
                    My reports
                  </Link>
                  .
                </p>
              </Dialog.Description>
              <div className="mt-4 flex justify-end">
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
                {REPORT_HINT}
              </Dialog.Description>
              <section
                aria-labelledby={`${ids}-sent`}
                className="mt-4 rounded-md border border-border bg-surface px-3 py-2 text-sm"
              >
                <h3 id={`${ids}-sent`} className="font-medium">
                  What will be sent
                </h3>
                <WhatIsSent
                  target={target}
                  noTime={
                    withoutTime ? (
                      <>You chose to send the report without the time, {timeOf(target)}.</>
                    ) : timeLeftOut ? (
                      TIME_LEFT_OUT
                    ) : undefined
                  }
                />
              </section>
              {target.shown ? (
                <p className="mt-3 text-sm [overflow-wrap:anywhere]" data-shown-value="">
                  <span className="text-fg-muted">Value on the page: </span>
                  <ReportedValue
                    value={target.shown.value}
                    unit={target.shown.unit}
                    displayFormat={target.shown.displayFormat}
                    className="font-medium"
                  />
                  {target.shown.at ? <>, {when(target.shown.at)}</> : null}
                  <span className="text-fg-muted">
                    . For your reference; the value is not sent.
                  </span>
                </p>
              ) : null}
              <label htmlFor={`${ids}-text`} className="mt-4 block text-sm font-medium">
                Description
              </label>
              <textarea
                ref={textarea}
                id={`${ids}-text`}
                dir="auto"
                rows={5}
                required
                value={text}
                // What is sent is what is in the box.
                readOnly={busy}
                aria-invalid={shownProblem ? true : undefined}
                aria-describedby={cn(countId, shownProblem && problemId)}
                onChange={(event) => {
                  setText(event.target.value);
                  draft.write(event.target.value);
                  setFailure(undefined);
                }}
                className={cn(
                  'mt-1 block min-h-28 w-full resize-y rounded-md border bg-surface-raised p-3 text-sm text-fg',
                  shownProblem ? 'border-error' : 'border-border-strong',
                )}
              />
              <p id={countId} className="mt-1 text-xs text-fg-muted" data-count="">
                {length === null
                  ? `More than ${numbers.format(DATA_ISSUE_TEXT_MAX_CHARS)}`
                  : numbers.format(length)}{' '}
                of {numbers.format(DATA_ISSUE_TEXT_MAX_CHARS)} characters
              </p>
              {shownProblem ? (
                <p id={problemId} role="alert" className="mt-1 text-sm font-medium">
                  <span aria-hidden="true">! </span>
                  {shownProblem}
                </p>
              ) : null}
              {failure ? (
                // A new answer is a new alert, also when it says the same.
                <div key={failure.attempt} className="mt-3">
                  <ErrorState error={failure.view} />
                  <p className="mt-1 text-xs text-fg-muted">Your text is kept.</p>
                  {failure.canLeaveOutTime ? (
                    <div className="mt-3">
                      <p id={`${ids}-no-time`} className="text-sm">
                        You can send the same report without the time, {timeOf(target)}. Nothing
                        else changes.
                      </p>
                      <Button
                        variant="secondary"
                        className="mt-2 aria-disabled:cursor-wait aria-disabled:opacity-60"
                        aria-disabled={busy || undefined}
                        aria-describedby={`${ids}-no-time`}
                        onClick={() => void submit(true)}
                      >
                        Send without the time
                      </Button>
                    </div>
                  ) : null}
                </div>
              ) : null}
              <div className="mt-5 flex flex-wrap items-center justify-end gap-2">
                <Button
                  asChild
                  variant="ghost"
                  className="mr-auto px-0 underline underline-offset-2"
                >
                  <Link to={MY_REPORTS_PATH}>My reports</Link>
                </Button>
                <Dialog.Close asChild>
                  <Button variant="secondary">Cancel</Button>
                </Dialog.Close>
                {/* aria-disabled, not disabled: a disabled button would drop the keyboard focus. */}
                <Button
                  ref={sendButton}
                  type="submit"
                  aria-disabled={busy || undefined}
                  className="aria-disabled:cursor-wait aria-disabled:opacity-60"
                >
                  {busy ? 'Sending…' : failure?.retry ? 'Try again' : 'Send'}
                </Button>
              </div>
            </form>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
