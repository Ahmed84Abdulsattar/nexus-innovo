import { useId, useState, type ReactNode } from 'react';
import type { AdminProject, AdminProjectSource } from '@nexus/shared';
import { useSetFeedsFields, useUnlinkSource } from '../../../api/queries';
import { useAccess } from '../../../auth';
import { EmptyState } from '../../../components/feedback';
import { Button, Card, CardTitle, ConfirmDialog, Tag } from '../../../components/ui';
import { Dash, Row, When } from '../integrations/format';
import { LINK_METHODS, SitePosition, SourceText } from '../linking/fields';
import { inputClass } from '../users/shared';
import { LinkSite } from './LinkSite';
import { describeProjectProblem, ProjectProblemNote } from './problems';
import { useNotice } from './shared';

const NOT_LISTED = 'Nexus holds no record of this site';

/** The site as DATOMS last listed it beside the project's own values. Nothing is judged for the reader. */
function Comparison({ project, source }: { project: AdminProject; source: AdminProjectSource }) {
  const site = source.sourceSite ?? null;
  const rows: { label: string; theirs: ReactNode; own: ReactNode }[] = [
    {
      label: 'Name',
      theirs: <SourceText value={site?.name} why={site ? 'The source gave no name' : NOT_LISTED} />,
      own: <bdi>{project.name}</bdi>,
    },
    {
      label: 'Type',
      theirs: (
        <SourceText
          value={site?.siteTypeName}
          why={site ? 'The source gave no site type' : NOT_LISTED}
        />
      ),
      own: <SourceText value={project.type} why="The project has no type" />,
    },
    {
      label: 'Position',
      theirs: site ? (
        <SitePosition latitude={site.latitude} longitude={site.longitude} />
      ) : (
        <Dash why={NOT_LISTED} />
      ),
      own:
        project.latitude === null || project.longitude === null ? (
          <Dash why="The project has no position" />
        ) : (
          <SitePosition latitude={project.latitude} longitude={project.longitude} />
        ),
    },
  ];
  return (
    <table className="mt-3 w-full table-fixed border-collapse text-left text-sm">
      <caption className="sr-only">The site and the project side by side</caption>
      <thead className="text-xs text-fg-muted">
        <tr>
          <th scope="col" className="w-1/5 py-2 pr-2 font-medium">
            <span className="sr-only">Field</span>
          </th>
          <th scope="col" className="py-2 pr-2 font-medium">
            Site in DATOMS
          </th>
          <th scope="col" className="py-2 font-medium">
            This project
          </th>
        </tr>
      </thead>
      <tbody>
        {rows.map(({ label, theirs, own }) => (
          // On a phone a long position wraps inside its own column.
          <tr
            key={label}
            className="border-t border-border align-top max-sm:[&_span]:whitespace-normal"
          >
            <th scope="row" className="py-2 pr-2 font-normal text-fg-muted">
              {label}
            </th>
            <td className="py-2 pr-2 [overflow-wrap:anywhere]">{theirs}</td>
            <td className="py-2 [overflow-wrap:anywhere]">{own}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

const nameOf = (source: AdminProjectSource) =>
  source.sourceSite?.name ?? source.sourceName ?? source.externalId;

function SourceCard({
  project,
  source,
  otherFeeds,
  onFeeds,
  onUnlink,
  pending,
  problem,
}: {
  project: AdminProject;
  source: AdminProjectSource;
  /** Another site of the project already fills its fields, and only one can. */
  otherFeeds: boolean;
  onFeeds: () => void;
  onUnlink: () => void;
  pending: boolean;
  problem: ReactNode;
}) {
  const titleId = `source-${source.id}`;
  const goneSince = source.sourceSite?.retiredAt ?? source.retiredAt;
  return (
    <article
      aria-labelledby={titleId}
      className="min-w-0 rounded-lg border border-border bg-surface-raised p-4 shadow-card"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <h3 id={titleId} className="min-w-0 text-base font-semibold [overflow-wrap:anywhere]">
          <bdi>{nameOf(source)}</bdi>
        </h3>
        {goneSince ? <Tag label="No longer listed" hollow /> : null}
      </div>
      <Comparison project={project} source={source} />
      <dl className="mt-3 border-t border-border pt-2">
        <Row label="Site id">
          <code className="text-xs">{source.externalId}</code> ({source.sourceSystem})
        </Row>
        {goneSince ? (
          <Row label="No longer listed since">
            <When iso={goneSince} />
          </Row>
        ) : null}
        <Row label="How it was linked">{LINK_METHODS[source.linkMethod]}</Row>
        <Row label="Linked">
          <When iso={source.linkedAt} />
        </Row>
        <Row label="Last seen in DATOMS">
          <When iso={source.lastSeenAt} why="No time recorded" />
        </Row>
        <Row label="Fills position and type">
          {source.feedsFields ? 'Yes, unless an administrator set them' : 'No'}
        </Row>
      </dl>
      {problem ? <div className="mt-3">{problem}</div> : null}
      <div className="mt-3 flex flex-wrap gap-2">
        {source.feedsFields || !otherFeeds ? (
          <Button
            variant="secondary"
            busy={pending}
            aria-disabled={pending || undefined}
            className="aria-disabled:cursor-wait aria-disabled:opacity-60"
            onClick={onFeeds}
          >
            <span>
              {source.feedsFields
                ? 'Stop filling position and type'
                : 'Let it fill position and type'}
              <span className="sr-only">: {nameOf(source)}</span>
            </span>
          </Button>
        ) : null}
        <Button variant="secondary" onClick={onUnlink}>
          Unlink<span className="sr-only">: {nameOf(source)}</span>
        </Button>
      </div>
      {!source.feedsFields && otherFeeds ? (
        <p className="mt-2 text-xs text-fg-muted">
          Another site of this project fills its position and type. Only one can.
        </p>
      ) : null}
    </article>
  );
}

/** A link that was removed. What DATOMS says of the site today is not shown: it may belong to another project (Q67). */
function PastLink({ source }: { source: AdminProjectSource }) {
  return (
    <li className="rounded-md border border-border bg-surface-raised p-3">
      <p className="text-sm font-medium [overflow-wrap:anywhere]">
        <SourceText value={source.sourceName} why="The source gave no name" />{' '}
        <code className="text-xs">
          {source.externalId} ({source.sourceSystem})
        </code>
      </p>
      <dl>
        <Row label="How it was linked">{LINK_METHODS[source.linkMethod]}</Row>
        <Row label="Linked">
          <When iso={source.linkedAt} />
        </Row>
        <Row label="Unlinked">
          <When iso={source.unlinkedAt} />
        </Row>
        <Row label="Reason">
          <SourceText value={source.unlinkReason} why="No reason was given" />
        </Row>
      </dl>
    </li>
  );
}

/**
 * The DATOMS sites linked to the project, with what DATOMS says of each beside the project's own values, and the links
 * removed before. Linking needs a role with all projects; switching the filling and unlinking do not.
 */
export function SourcesTab({ project }: { project: AdminProject }) {
  const { allProjects } = useAccess();
  const retired = project.retiredAt !== null;
  const panel = useId();
  const reasonId = useId();
  const [linking, setLinking] = useState(false);
  const [unlinking, setUnlinking] = useState<AdminProjectSource | null>(null);
  const [reason, setReason] = useState('');
  const notice = useNotice();
  const feeds = useSetFeedsFields();
  const unlink = useUnlinkSource();

  const active = project.sources.filter((source) => source.active);
  const past = project.sources.filter((source) => !source.active);

  const setFeeds = (source: AdminProjectSource) => {
    if (feeds.isPending) return;
    notice.clear();
    const feedsFields = !source.feedsFields;
    feeds.mutate(
      { projectId: project.id, linkId: source.id, feedsFields },
      {
        onSuccess: () =>
          notice.say(
            feedsFields
              ? `${nameOf(source)} now fills the position and type that no administrator has set, from the next catalogue run.`
              : `${nameOf(source)} no longer fills the position and type. The values stay as they are.`,
          ),
      },
    );
  };

  const runUnlink = () => {
    if (!unlinking) return;
    const text = reason.trim();
    unlink.mutate(
      { projectId: project.id, linkId: unlinking.id, ...(text ? { reason: text } : {}) },
      {
        onSuccess: () => {
          setUnlinking(null);
          notice.say(
            `Unlinked ${nameOf(unlinking)}. The link is kept under “Removed links”.`,
            true,
          );
        },
      },
    );
  };

  return (
    <div className="flex flex-col gap-4">
      <p className="max-w-prose text-sm text-fg-muted">
        The DATOMS sites this project stands for. New equipment of a linked site joins the project
        on its own. “—” means there is no value.
      </p>
      {retired ? (
        <p className="text-sm font-medium">
          The project is retired, so no site can be linked to it until it is restored.
        </p>
      ) : allProjects ? (
        <Card aria-label="Link a site">
          <Button
            variant="secondary"
            aria-expanded={linking}
            aria-controls={panel}
            onClick={() => {
              notice.clear();
              setLinking(!linking);
            }}
          >
            {linking ? 'Close “Link a site”' : 'Link a site'}
          </Button>
          <div id={panel} className="mt-4 empty:hidden">
            {linking ? (
              <LinkSite
                project={project}
                onCloseAutoFocus={notice.takeFocus}
                onLinked={(text) => {
                  setLinking(false);
                  notice.say(text, true);
                }}
              />
            ) : null}
          </div>
        </Card>
      ) : null}
      {notice.element}
      <section aria-label="Linked sites" className="flex flex-col gap-3">
        <CardTitle className="mb-0">Linked sites</CardTitle>
        {active.length === 0 ? (
          <EmptyState
            title="No DATOMS site is linked"
            message="The project shows what an administrator entered, and its equipment is added by hand."
          />
        ) : (
          active.map((source) => (
            <SourceCard
              key={source.id}
              project={project}
              source={source}
              otherFeeds={active.some((other) => other.id !== source.id && other.feedsFields)}
              onFeeds={() => setFeeds(source)}
              onUnlink={() => {
                unlink.reset();
                notice.clear();
                setReason('');
                setUnlinking(source);
              }}
              pending={feeds.isPending}
              problem={
                feeds.isError && feeds.variables.linkId === source.id ? (
                  <ProjectProblemNote problem={describeProjectProblem(feeds.error, 'feed')} />
                ) : null
              }
            />
          ))
        )}
      </section>
      {past.length > 0 ? (
        <section aria-label="Removed links" className="flex flex-col gap-3">
          <CardTitle className="mb-0">Removed links</CardTitle>
          <ul className="flex flex-col gap-2">
            {past.map((source) => (
              <PastLink key={source.id} source={source} />
            ))}
          </ul>
        </section>
      ) : null}
      <ConfirmDialog
        open={unlinking !== null}
        onOpenChange={(open) => (open ? undefined : setUnlinking(null))}
        onCloseAutoFocus={notice.takeFocus}
        title="Unlink this site?"
        confirmLabel="Unlink site"
        pending={unlink.isPending}
        onConfirm={runUnlink}
        description={
          unlinking ? (
            <>
              <p>
                <strong>{nameOf(unlinking)}</strong>{' '}
                <code className="text-xs">({unlinking.externalId})</code> no longer belongs to{' '}
                <strong>{project.name}</strong>.
              </p>
              <p className="mt-2">
                Nothing is deleted: the equipment and the readings stay in this project, and the
                link is kept as history. New equipment of the site no longer joins on its own, and
                Nexus does not link the site again by itself.
              </p>
              {allProjects ? null : (
                <p className="mt-2 font-medium text-fg">
                  You cannot undo this: only an administrator whose role covers all projects can
                  link the site again.
                </p>
              )}
              <label htmlFor={reasonId} className="mt-3 mb-1 block font-medium text-fg">
                Reason (optional, kept with the link)
              </label>
              <input
                id={reasonId}
                type="text"
                value={reason}
                maxLength={500}
                onChange={(event) => setReason(event.target.value)}
                autoComplete="off"
                className={inputClass}
              />
            </>
          ) : null
        }
        error={
          unlink.isError ? (
            <ProjectProblemNote problem={describeProjectProblem(unlink.error, 'unlink')} />
          ) : null
        }
      />
    </div>
  );
}
