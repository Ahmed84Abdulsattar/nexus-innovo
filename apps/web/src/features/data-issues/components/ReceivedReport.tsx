import { useId, useLayoutEffect, useRef, type ReactNode } from 'react';
import { Link } from 'react-router';
import { useMarkDataIssuesRead, type DataIssueItem } from '../../../api/queries';
import { hasPermission, useAccess } from '../../../auth';
import { Missing } from '../../../components/data/Missing';
import { ReadMark } from '../../../components/data/ReadMark';
import { ErrorState, FOCUS_RING, LOAD_MORE_ITEM } from '../../../components/feedback';
import { Button, Tag } from '../../../components/ui';
import { describeRecipientError } from '../errors';
import { STATUS_LABELS } from '../labels';
import { Pair, ReportSubject, Resolution, When } from './ReportParts';
import { UserText } from './UserText';

/** A person as the API names them, with "(you)" for the user. */
export function Person({ person }: { person: DataIssueItem['reporter'] }) {
  const { userId } = useAccess();
  return (
    <>
      {person.displayName ? (
        <bdi>{person.displayName}</bdi>
      ) : (
        <Missing srLabel="">
          <span className="ml-1">Name not known</span>
        </Missing>
      )}
      {person.id === userId ? ' (you)' : null}
    </>
  );
}

/** The asset, as a link to its device card with `asset.read`; a card the user cannot see is its own not-found page. */
function AssetName({ item }: { item: DataIssueItem }): ReactNode {
  const access = useAccess();
  if (!item.asset) return <Missing srLabel="None named" />;
  const name = <bdi>{item.asset.name}</bdi>;
  return hasPermission(access, 'asset.read') ? (
    <Link
      to={`/assets/${encodeURIComponent(item.asset.id)}`}
      state={{ projectId: item.project.id }}
      className="inline-flex min-h-11 min-w-11 items-center font-medium underline underline-offset-2"
    >
      {name}
    </Link>
  ) : (
    name
  );
}

/**
 * One report as a recipient sees it, exactly as stored. Neutral tags only: the status is of the report, never of the
 * data. A long text is cut to a few lines until the report is opened; opening it marks it read. Nothing is marked
 * because it was on screen.
 */
export function ReceivedReport({
  item,
  open,
  leftList,
  onToggle,
  onMarked,
  onChangeStatus,
}: {
  item: DataIssueItem;
  open: boolean;
  /** Changed here, and the filters no longer match it. */
  leftList: boolean;
  onToggle: () => void;
  /** The API marked it read. */
  onMarked: () => void;
  /** Opens the resolve or reopen dialog; undefined without the right to. */
  onChangeStatus: ((opener: HTMLElement) => void) | undefined;
}) {
  const ids = useId();
  const title = `${ids}-title`;
  const body = `${ids}-body`;
  const article = useRef<HTMLElement>(null);
  const mark = useMarkDataIssuesRead();
  const resolved = item.status === 'resolved';

  const markRead = () => {
    if (item.read || mark.isPending) return;
    // `marked` is 0 when the API ignored the report (it is gone, or was read meanwhile): the list then tells.
    mark.mutate(
      { ids: [item.id] },
      { onSuccess: (marked) => (marked > 0 ? onMarked() : undefined) },
    );
  };
  // "Mark read" goes away once the report is read: the keyboard stays on the report.
  const pressed = useRef(false);
  useLayoutEffect(() => {
    if (!item.read || !pressed.current) return;
    pressed.current = false;
    if ((document.activeElement ?? document.body) === document.body)
      article.current?.focus({ preventScroll: true });
  }, [item.read]);

  return (
    <article
      ref={article}
      aria-labelledby={title}
      {...LOAD_MORE_ITEM}
      className={`min-w-0 overflow-hidden rounded-lg border border-border bg-surface-raised p-4 shadow-card ${FOCUS_RING}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <p id={title} className="text-sm font-medium">
            Reported <When iso={item.reportedAt} />
          </p>
          <ReadMark read={item.read} />
        </div>
        <Tag label={STATUS_LABELS[item.status]} hollow={!resolved} />
      </div>
      <dl className="mt-3 grid items-baseline gap-x-4 gap-y-2 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6">
        <ReportSubject item={item} asset={<AssetName item={item} />} />
        <Pair label="Reported by">
          <Person person={item.reporter} />
        </Pair>
      </dl>
      <div id={body}>
        <p className="mt-3 text-xs text-fg-muted">Description</p>
        <UserText text={item.description} clamp={!open} className="text-sm" />
        {resolved ? (
          <Resolution
            at={item.resolvedAt}
            by={item.resolvedBy ? <Person person={item.resolvedBy} /> : null}
            note={item.resolutionNote}
            className="mt-3"
            clampNote={!open}
          />
        ) : null}
        {open ? (
          <dl className="mt-3 grid gap-x-4 gap-y-2 border-t border-border pt-3 sm:grid-cols-2">
            <Pair label="Asset ID in DATOMS">
              {item.asset?.externalId ? (
                <bdi>{item.asset.externalId}</bdi>
              ) : (
                <Missing srLabel="None" />
              )}
            </Pair>
            <Pair label="Parameter key">
              {item.parameter ? (
                <code className="font-mono text-xs">{item.parameter.key}</code>
              ) : (
                <Missing srLabel="None" />
              )}
            </Pair>
          </dl>
        ) : null}
      </div>
      {mark.isError && !item.read ? (
        <div className="mt-3">
          <ErrorState error={describeRecipientError(mark.error, 'read').view} />
        </div>
      ) : null}
      <div className="mt-3 flex flex-wrap gap-2">
        <Button
          variant="secondary"
          aria-expanded={open}
          aria-controls={body}
          aria-describedby={title}
          onClick={() => {
            if (!open) markRead();
            onToggle();
          }}
        >
          {open ? 'Hide details' : 'Details'}
        </Button>
        {item.read ? null : (
          <Button
            variant="secondary"
            // aria-disabled, not disabled: a disabled button would drop the keyboard focus.
            aria-disabled={mark.isPending || undefined}
            aria-describedby={title}
            className="aria-disabled:cursor-wait aria-disabled:opacity-60"
            onClick={(event) => {
              pressed.current = document.activeElement === event.currentTarget;
              markRead();
            }}
          >
            Mark read
          </Button>
        )}
        {onChangeStatus ? (
          // One button whose words change, so focus comes back to it after the dialog.
          <Button
            variant="secondary"
            aria-haspopup="dialog"
            aria-describedby={title}
            onClick={(event) => onChangeStatus(event.currentTarget)}
          >
            {resolved ? 'Reopen' : 'Mark resolved'}
          </Button>
        ) : null}
      </div>
      {leftList ? (
        <p className="mt-2 text-xs text-fg-muted">
          It no longer matches the filters. It stays here until you change them or leave the page.
        </p>
      ) : null}
    </article>
  );
}
