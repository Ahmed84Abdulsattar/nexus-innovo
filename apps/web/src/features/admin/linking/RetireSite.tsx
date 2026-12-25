import { useId, useRef, useState } from 'react';
import type { AdminSourceSite, AdminSourceSiteLink } from '@nexus/shared';
import { useRetireSourceSite } from '../../../api/queries';
import { canManageLinking, useAccess } from '../../../auth';
import { ConfirmDialog } from '../../../components/ui';
import { When } from '../integrations/format';
import { useNotice } from '../projects/shared';
import { inputClass } from '../users/shared';
import { Refused } from './fields';
import {
  describeLinkProblem,
  IN_PROJECTS,
  isSiteProjectChanged,
  SITE_LINK_CHANGED,
} from './reasons';

/**
 * What happens to the link and the project (docs/07 section 6). Only a project Nexus created from a site ever retires on
 * its own. The list does not say whether the project is retired already, so this says what Nexus will or will not do, and
 * never that the project is active. An `admin` link can belong to a project Nexus created from this very site (unlinked,
 * restored and linked again), so this never says that it did not.
 */
function ProjectEffect({ link }: { link: AdminSourceSiteLink | null }) {
  if (link === null) {
    return <p className="mt-2">It is not linked to a project, so no project changes now.</p>;
  }
  return (
    <p className="mt-2">
      Its link to project{' '}
      <strong className="text-fg">
        <bdi>{link.projectName ?? 'Unnamed project'}</bdi>
      </strong>{' '}
      {link.retiredAt ? (
        <>
          was already retired <When iso={link.retiredAt} />.
        </>
      ) : (
        'is retired now, together with the site.'
      )}{' '}
      The project itself does not change now.{' '}
      {link.linkMethod === 'created'
        ? 'At a catalogue run at least 24 hours later, Nexus retires it on its own if it is still active, so it leaves the map and the lists. Nexus does not retire it while another site, or equipment that is not from this site, still keeps it.'
        : 'Nexus does not retire it because of this site: an administrator or a name match linked them. Nexus can retire it later only if it created it from another site that DATOMS no longer lists either.'}
    </p>
  );
}

/** Which site it is: the first words of the dialog. */
function Which({ site }: { site: AdminSourceSite }) {
  return (
    <>
      {site.name === null ? (
        'Retire the DATOMS site without a name, '
      ) : (
        <>
          Retire DATOMS site{' '}
          <strong className="text-fg">
            <bdi>{site.name}</bdi>
          </strong>
          ,{' '}
        </>
      )}
      id <code className="text-xs">{site.externalId}</code>.
    </>
  );
}

function Consequences({ site }: { site: AdminSourceSite }) {
  return (
    <>
      <p>
        <Which site={site} /> DATOMS no longer lists it: it was missing from the last complete site
        lists. Last listed <When iso={site.lastSeenAt} />.
      </p>
      <ProjectEffect link={site.link} />
      <p className="mt-2 font-medium text-fg">
        No history is deleted: the site, {site.link ? 'its link, ' : ''}the equipment and all past
        readings are kept.
      </p>
      <p className="mt-2">
        If DATOMS lists the site again, the next catalogue run brings the site back.
        {site.link
          ? ` Its link comes back too, but only while the project has not retired. A retired project does not come back on its own: unlink the site, restore the project, then link the site again, ${IN_PROJECTS}.`
          : ''}
      </p>
      {site.link ? (
        <p className="mt-2">
          If DATOMS gave this site a new id, link the new id to the project afterwards.
        </p>
      ) : null}
      <p className="mt-2">
        Other missing sites: once this one is retired, the next catalogue run may retire them on its
        own, and their projects can follow at least 24 hours later.
      </p>
    </>
  );
}

/** The list was read again and the site's link is not the one the dialog tells about. A retired site is the API's to answer. */
function linkDiffers(shown: AdminSourceSite, sites: readonly AdminSourceSite[]): boolean {
  const now = sites.find((s) => s.id === shown.id);
  return (
    now !== undefined &&
    now.retiredAt === null &&
    (now.link?.projectId !== shown.link?.projectId ||
      now.link?.linkMethod !== shown.link?.linkMethod ||
      now.link?.retiredAt !== shown.link?.retiredAt)
  );
}

/**
 * The admin action "retire this site" (Q123, D21-06j) of the DATOMS sites tab. `start` opens the confirm for a site; it
 * is absent for a person the API would refuse (it needs `admin.integrations` and a role with all projects, docs/08).
 * The notice and the dialog stand outside the list, because the row leaves it with the change.
 *
 * The dialog tells about the site as it was when it opened, and the API checks that link (Q330). Once the link is known to
 * be another one, from the 409 or from `sites` (the list, read again), the dialog takes its words back and sends nothing
 * more: the person opens it again and reads the new ones.
 */
export function useRetireSite(sites: readonly AdminSourceSite[]) {
  const allowed = canManageLinking(useAccess());
  const retire = useRetireSourceSite();
  const [site, setSite] = useState<AdminSourceSite | null>(null);
  const [reason, setReason] = useState('');
  const notice = useNotice();
  const reasonId = useId();
  const hintId = useId();
  /** Set at once, unlike `isPending`: two quick clicks send one request. */
  const sending = useRef(false);

  const refusedAsChanged = isSiteProjectChanged(retire.error);
  const changed =
    refusedAsChanged || (site !== null && !retire.isPending && linkDiffers(site, sites));

  const run = () => {
    if (changed || site === null || sending.current) return;
    sending.current = true;
    const text = reason.trim();
    retire.mutate(
      {
        siteId: site.id,
        expectedProjectId: site.link?.projectId ?? null,
        ...(text ? { reason: text } : {}),
      },
      {
        onSuccess: () => {
          setSite(null);
          notice.say(
            <>
              Retired DATOMS site <bdi>{site.name ?? site.externalId}</bdi>. Nothing was deleted
              {site.link ? ', and this did not change its project' : ''}.
            </>,
            true,
          );
        },
        onSettled: () => {
          sending.current = false;
        },
      },
    );
  };

  return {
    start: allowed
      ? (chosen: AdminSourceSite) => {
          retire.reset();
          notice.clear();
          setReason('');
          setSite(chosen);
        }
      : undefined,
    notice: notice.element,
    dialog: (
      <ConfirmDialog
        open={site !== null && allowed}
        onOpenChange={(open) => (open ? undefined : setSite(null))}
        onCloseAutoFocus={notice.takeFocus}
        title="Retire this site?"
        confirmLabel="Retire site"
        pending={retire.isPending}
        blocked={changed}
        onConfirm={run}
        description={
          site === null ? null : changed ? (
            <p>
              <Which site={site} />
            </p>
          ) : (
            <>
              <Consequences site={site} />
              <label htmlFor={reasonId} className="mt-3 mb-1 block font-medium text-fg">
                Reason (optional)
              </label>
              <input
                id={reasonId}
                type="text"
                dir="auto"
                value={reason}
                maxLength={500}
                onChange={(event) => setReason(event.target.value)}
                autoComplete="off"
                aria-describedby={hintId}
                className={inputClass}
              />
              <p id={hintId} className="mt-1 text-xs">
                Kept in the audit log with this change. If the site is already retired by then,
                nothing changes and the reason is not kept.
              </p>
            </>
          )
        }
        error={
          retire.isError || changed ? (
            <div className="space-y-3">
              {retire.isError ? (
                <Refused problem={describeLinkProblem(retire.error, 'retire')} />
              ) : null}
              {changed && !refusedAsChanged ? <Refused problem={SITE_LINK_CHANGED} /> : null}
            </div>
          ) : null
        }
      />
    ),
  };
}
