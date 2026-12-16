import type { AdminLinkTodo } from '@nexus/shared';
import { useProjectNames } from '../../../api/queries';
import { Button, Tag } from '../../../components/ui';
import { Dash, Row, When } from '../integrations/format';
import { AdminProjectsLink, ProjectLink, SitePosition, SourceText } from './fields';
import { entityLabel, needsProjects, reasonView, UNLISTED_CONFIRM, UNLISTED_SITE } from './reasons';

/** A suggestion the admin may confirm: an open site item with a suggested project that is not blocked. */
export function canConfirm(item: AdminLinkTodo): boolean {
  return (
    item.entityType === 'site' &&
    item.status === 'open' &&
    item.suggestedProjectId !== null &&
    item.reason !== 'name_match_blocked'
  );
}

const STATUS_TAGS: Record<AdminLinkTodo['status'], { label: string; hollow: boolean }> = {
  open: { label: 'Open', hollow: false },
  linked: { label: 'Linked', hollow: false },
  ignored: { label: 'Dismissed', hollow: true },
};

function Candidates({ ids }: { ids: readonly string[] }) {
  const { names, loading, error } = useProjectNames(ids.length > 0);
  return (
    <div className="mt-3 rounded-md border border-border bg-surface p-3 text-sm">
      <p className="font-semibold">Projects with the same name</p>
      <ul aria-label="Candidate projects" className="mt-1 flex flex-col">
        {ids.map((id) => {
          const name = names.get(id);
          return (
            <li key={id} className="[overflow-wrap:anywhere]">
              {name ? (
                <span className="flex flex-wrap items-center gap-x-4">
                  <ProjectLink id={id} name={name} />
                  <AdminProjectsLink project={{ id, name }} />
                </span>
              ) : (
                <span className="inline-flex min-h-11 items-center gap-2">
                  <Dash
                    why="Name not available"
                    note={loading ? 'Loading the name…' : error ? 'Name not loaded' : ''}
                  />
                  <span className="text-xs text-fg-muted">{id}</span>
                </span>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/**
 * One to-do item as the worker recorded it: the source id and name exactly as reported, the type and position of a
 * site ("—" when the source gave none), why it is here (with the code) and what the admin can do, the suggested
 * project or the candidates, and the actions for an open item.
 */
export function LinkTodoCard({
  item,
  onConfirm,
  onDismiss,
}: {
  item: AdminLinkTodo;
  onConfirm: (item: AdminLinkTodo) => void;
  onDismiss: (item: AdminLinkTodo) => void;
}) {
  const reason = reasonView(item.reason, item.entityType);
  const status = STATUS_TAGS[item.status];
  const titleId = `todo-${item.id}`;
  return (
    <article
      aria-labelledby={titleId}
      className="min-w-0 rounded-lg border border-border bg-surface-raised p-4 shadow-card"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <h2 id={titleId} className="min-w-0 text-base font-semibold [overflow-wrap:anywhere]">
          <SourceText value={item.name} why="The source gave no name" />
        </h2>
        <span className="flex flex-wrap gap-1.5">
          <Tag label={entityLabel(item.entityType)} />
          <Tag label={status.label} hollow={status.hollow} />
        </span>
      </div>

      <dl className="mt-2">
        <Row label="Source id">
          <code className="text-xs">{item.externalId}</code>
        </Row>
        <Row label="Source system">{item.sourceSystem}</Row>
        {item.entityType === 'site' ? (
          <>
            <Row label="Site type">
              <SourceText value={item.siteTypeName} why="The source gave no site type" />
            </Row>
            <Row label="Position">
              <SitePosition latitude={item.latitude} longitude={item.longitude} />
            </Row>
          </>
        ) : null}
        <Row label="Why it is here">
          {reason ? (
            <>
              <span className="font-medium">{reason.label}</span>{' '}
              <code className="text-xs text-fg-muted">({item.reason})</code>
              <span className="mt-0.5 block text-fg-muted">{reason.text}</span>
              {reason.action && item.status === 'open' ? (
                <span className="mt-1 block">
                  <span className="font-medium">What you can do:</span> {reason.action}
                  {needsProjects(reason.action) ? (
                    <span className="block">
                      <AdminProjectsLink />
                    </span>
                  ) : null}
                </span>
              ) : null}
            </>
          ) : (
            <Dash why="The worker gave no reason" />
          )}
        </Row>
        {item.recordRetired && item.status === 'open' && !reason?.saysUnlisted ? (
          <Row label="In the DATOMS list">
            <span className="font-medium">{UNLISTED_SITE}</span>
            {canConfirm(item) ? (
              <span className="mt-0.5 block text-fg-muted">{UNLISTED_CONFIRM}</span>
            ) : null}
          </Row>
        ) : null}
        <Row label="Created">
          <When iso={item.createdAt} />
        </Row>
        {item.status !== 'open' ? (
          <Row label={item.status === 'linked' ? 'Linked' : 'Dismissed'}>
            <When iso={item.resolvedAt} why="No time recorded" />
          </Row>
        ) : null}
      </dl>

      {item.suggestedProjectId ? (
        <div className="mt-3 rounded-md border border-border bg-surface p-3 text-sm">
          <p className="font-semibold">
            {item.reason === 'name_match_blocked' ? 'Matching project' : 'Suggested project'}
          </p>
          <p className="flex flex-wrap items-center gap-x-4 [overflow-wrap:anywhere]">
            <ProjectLink id={item.suggestedProjectId} name={item.suggestedProjectName} />
            <AdminProjectsLink
              project={{ id: item.suggestedProjectId, name: item.suggestedProjectName }}
            />
          </p>
        </div>
      ) : null}
      {item.candidateProjectIds.length > 0 ? <Candidates ids={item.candidateProjectIds} /> : null}

      {item.status === 'open' ? (
        <div className="mt-3 flex flex-wrap gap-2">
          {canConfirm(item) ? (
            <Button onClick={() => onConfirm(item)}>
              Confirm link<span className="sr-only">: {item.name ?? item.externalId}</span>
            </Button>
          ) : null}
          <Button variant="secondary" onClick={() => onDismiss(item)}>
            Dismiss<span className="sr-only">: {item.name ?? item.externalId}</span>
          </Button>
        </div>
      ) : null}
    </article>
  );
}
