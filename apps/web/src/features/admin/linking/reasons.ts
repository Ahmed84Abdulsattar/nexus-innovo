import type { ProblemCode } from '@nexus/shared';
import { ApiError } from '../../../api/client';
import { describeError } from '../../../api/errors';

export interface ReasonView {
  label: string;
  text: string;
  action?: string;
  /** The text already says that DATOMS no longer lists the site, so the card does not say it again. */
  saysUnlisted?: true;
}

/**
 * Where an admin links, unlinks, restores or moves by hand: the admin Projects screen (S3-09). The one place of these
 * words (Q171). A text that has them is shown with a link to that screen (`needsProjects`).
 */
export const IN_PROJECTS = 'in Admin, Projects';
export const needsProjects = (text: string | undefined): boolean =>
  text?.includes(IN_PROJECTS) === true;

/** For an open `site` item with `recordRetired` (Q170), on the card and again in the confirm dialog. */
export const UNLISTED_SITE = 'DATOMS no longer lists this site.';
export const UNLISTED_CONFIRM =
  'You can still link it. The link then stays until an administrator removes it.';

/**
 * Plain-language text for the `reason` codes the worker writes on a to-do item (ADR 0012 section 4,
 * docs/10). The code itself is always shown next to the text, and a code not listed here keeps its
 * words and says it is not explained, so a new worker reason never hides behind a guess. `action` says what an admin
 * can do about it, for the reasons where the buttons of the item do not say it all.
 */
const REASONS: Record<string, ReasonView> = {
  site_not_linked: {
    label: 'Site not linked',
    text: 'The source reports this site, but no Nexus project is linked to it and nothing matched by name.',
    action: `Link it to its project ${IN_PROJECTS}, or dismiss this item.`,
  },
  name_match: {
    label: 'Name matches one project',
    text: 'The site name is the same as exactly one active project. Confirm to link them, or dismiss.',
  },
  name_match_blocked: {
    label: 'Name match blocked',
    text: 'The site name matches one project, but that project already has a link from this source, so Nexus will not link a second site to it. The project is shown so you can see why.',
  },
  ambiguous_name: {
    label: 'Name matches several projects',
    text: 'More than one active project has this name (or another new site has the same name), so Nexus cannot choose.',
    action: `Link the site to the project it belongs to ${IN_PROJECTS}, or dismiss this item.`,
  },
  previously_unlinked: {
    label: 'Previously unlinked',
    text: 'An administrator unlinked this site from a project before, so Nexus does not link it or create a project for it on its own.',
    action: `To link it again, choose its project ${IN_PROJECTS}. If it should stay unlinked, dismiss this item.`,
  },
  invalid_site_name: {
    label: 'Site name not usable',
    text: 'The name the source gave is not a valid project name (for example it is too long or has control characters), so it cannot be matched.',
    action: `Correct the name in DATOMS; the next catalogue run reads it again. Or link the site to its project ${IN_PROJECTS}, or dismiss this item.`,
  },
  no_site_name: {
    label: 'No site name',
    text: 'The source gave this site no name, so it cannot be matched or created automatically.',
    action: `Give the site a name in DATOMS; the next catalogue run reads it. Or link the site to its project ${IN_PROJECTS}, or dismiss this item.`,
  },
  site_retired: {
    label: 'Site no longer listed',
    text: 'DATOMS no longer lists this site, but at least one asset still names it. A link the site had stays retired, and Nexus links or creates nothing for it on its own. The asset keeps its project.',
    action:
      'Check the site of that asset in DATOMS. If DATOMS lists the site again, its link comes back on its own at the next catalogue run, as long as its project has not been retired. If nothing needs to change, dismiss this item.',
    saysUnlisted: true,
  },
  project_has_equipment: {
    label: 'Project kept: it still has equipment',
    text: 'DATOMS no longer lists this site, so Nexus would normally retire its project. The project was kept because it still has equipment from another site, or equipment whose site is not known.',
    action: `Move that equipment to the project it belongs to, or link this project to another site, ${IN_PROJECTS}. If the project should simply stay, dismiss this item.`,
    saysUnlisted: true,
  },
  project_retired: {
    label: 'Linked project retired',
    text: 'This site is linked to a project that has been retired, so the project is not on the map or in the lists. Nexus never brings a retired project back on its own.',
    action: `To use the project again, restore it ${IN_PROJECTS}; if Nexus created it from this site, the site must be unlinked from it first. To use another project, unlink the site and link it to that one. If the project should stay retired, dismiss this item.`,
  },
  dismissed: {
    label: 'Dismissed',
    text: 'An administrator dismissed this item. Nothing is linked or created for it automatically.',
  },
  no_site: {
    label: 'Asset has no site',
    text: 'The source gives this asset no site, so it cannot join a project on its own.',
    action: `Assign it to a project ${IN_PROJECTS}, or dismiss this item.`,
  },
  unknown_asset_type: {
    label: 'Unknown asset type',
    text: 'The asset type is not in Nexus yet.',
  },
  no_type: {
    label: 'Asset has no type',
    text: 'The source gives this asset no type.',
  },
};

/**
 * The codes that mean something else on an `asset` item. The worker writes `site_not_linked` for both kinds: on an
 * asset it is about the site the asset names, not about the item itself (D21-06h QA B2).
 */
const ASSET_REASONS: Record<string, ReasonView> = {
  site_not_linked: {
    label: 'Its site has no project',
    text: 'The source gives this asset a site, but no Nexus project is linked to that site, so the asset is in no project yet.',
    action: `Link the site of this asset: confirm the site's own item if it is in this list with a suggestion, or link the site to its project ${IN_PROJECTS}. The asset joins the project at the next catalogue run.`,
  },
};

export function reasonView(reason: string | null, entityType?: string): ReasonView | null {
  if (reason === null) return null;
  const known = (views: Record<string, ReasonView>) =>
    Object.hasOwn(views, reason) ? views[reason] : undefined;
  return (
    (entityType === 'asset' ? known(ASSET_REASONS) : undefined) ??
    known(REASONS) ?? {
      label: reason.replace(/_/g, ' '),
      text: 'Nexus has no explanation for this reason code yet. The code is shown as the worker wrote it.',
    }
  );
}

export const ENTITY_LABELS: Record<string, string> = {
  site: 'Site',
  asset: 'Asset',
  asset_type: 'Asset type',
  status_value: 'Status value',
};
export const entityLabel = (type: string) => ENTITY_LABELS[type] ?? type;

export interface LinkProblem {
  title: string;
  message: string;
  detail?: string;
}

/** The refusals the web can explain, by the problem `code` (docs/10 "Errors"). Their `detail` is not shown. */
const CONFLICTS: Partial<Record<ProblemCode, LinkProblem>> = {
  project_retired: {
    title: 'The project is retired',
    message: `The suggested project has been retired since the suggestion was made. Restore it, or link the site to another project, ${IN_PROJECTS}.`,
  },
  link_todo_suggestion_stale: {
    title: 'The suggestion is out of date',
    message: `The suggested project was renamed, or another project now has the same name, so the match no longer holds. Nothing was linked. Link the site to its project ${IN_PROJECTS}.`,
  },
  source_already_linked: {
    title: 'Already linked',
    message: `This site id (or the suggested project) already has a link from this source, so nothing was added. If that link is wrong, unlink it first ${IN_PROJECTS}.`,
  },
  link_todo_already_linked: {
    title: 'Already linked',
    message:
      'This item was linked in the meantime, so it cannot be dismissed. The list was refreshed.',
  },
  link_todo_not_open: {
    title: 'Already handled',
    message: 'Someone else linked or dismissed this item. The list was refreshed.',
  },
  link_todo_no_suggestion: {
    title: 'No suggestion to confirm',
    message: 'The item no longer has a suggested project.',
  },
  source_site_not_missing: {
    title: 'Not missing from DATOMS now',
    message:
      'DATOMS lists this site again, or it has not been missing for long enough, or no complete site list was read in the last 24 hours. Nothing was retired.',
  },
  source_site_project_changed: {
    title: 'The link of this site changed',
    message:
      'Its link to a project is not the one this dialog showed. Nothing was retired. Close this dialog and choose “Retire this site” again to read what happens now.',
  },
  data_busy: {
    title: 'Nexus was busy',
    message: 'Someone else was changing the same data, so nothing was done. Try again.',
  },
};

/**
 * The same in an open confirm, when the list was read again and the link in it is another one (Q330). Nothing was sent
 * for this, so it does not say what was retired.
 */
export const SITE_LINK_CHANGED: LinkProblem = {
  title: 'The link of this site changed',
  message:
    'Its link to a project is not the one this dialog showed. Close this dialog and choose “Retire this site” again to read what happens now.',
};

const codeOf = (error: unknown): string | undefined =>
  error instanceof ApiError && error.status === 409
    ? (error.problem as { code?: string } | undefined)?.code
    : undefined;
/** The 409 of Q330: the same dialog must not send again, because what it said is out of date. */
export const isSiteProjectChanged = (error: unknown): boolean =>
  codeOf(error) === 'source_site_project_changed';

/**
 * What an admin reads when a confirm, a dismiss or a "retire this site" is refused. A 409 with a code the web knows has
 * the web's own words only; any other refusal also shows the API's `detail` as received.
 */
export function describeLinkProblem(
  error: unknown,
  action: 'confirm' | 'dismiss' | 'retire',
): LinkProblem {
  const view = describeError(error);
  const detail = view.problemDetail;
  const withDetail = (p: Omit<LinkProblem, 'detail'>): LinkProblem =>
    detail ? { ...p, detail } : p;
  if (error instanceof ApiError && error.status === 409) {
    const code = codeOf(error);
    const known =
      code !== undefined && Object.hasOwn(CONFLICTS, code)
        ? CONFLICTS[code as ProblemCode]
        : undefined;
    return (
      known ??
      withDetail({
        title: 'Not accepted',
        message: 'The item changed, so nothing was done. The list was refreshed.',
      })
    );
  }
  if (view.kind === 'not-found') {
    return {
      title: 'No longer there',
      message:
        action === 'retire'
          ? 'The site was not found, so nothing was retired.'
          : 'The item was not found. The list was refreshed.',
    };
  }
  if (action === 'retire') {
    if (view.kind === 'forbidden') {
      return {
        title: 'Not allowed',
        message:
          'Retiring a site needs an admin role that covers all projects. Nothing was retired.',
      };
    }
    // No usable answer: the site may have been retired, so never say that nothing happened.
    if (!(error instanceof ApiError) || error.status >= 500) {
      return {
        title: view.title,
        message:
          'Nexus did not get a clear answer, so the site may or may not have been retired. Check the site in the list before you try again. Trying again is safe.',
      };
    }
  }
  if (error instanceof ApiError && error.status === 422) {
    return withDetail({
      title: 'Not accepted',
      message:
        action === 'confirm'
          ? 'Nexus refused this: only a site item can be confirmed, and its source system must be enabled.'
          : 'Nexus did not accept the reason. Shorten it or remove special characters, then try again.',
    });
  }
  return withDetail({ title: view.title, message: view.message });
}
