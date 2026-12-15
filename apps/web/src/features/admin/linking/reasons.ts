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
 * Where an admin links, unlinks, restores or moves by hand: the admin Projects screen, which the web app does not have
 * yet. The one place of this advice (Q171): the S3-09 web task replaces it here, and every text follows.
 */
export const IN_PROJECTS =
  'in Admin, Projects (that screen is not available yet; until it is, ask the Nexus team)';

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
  },
  no_site_name: {
    label: 'No site name',
    text: 'The source gave this site no name, so it cannot be matched or created automatically.',
  },
  site_retired: {
    label: 'Site no longer listed',
    text: 'DATOMS no longer lists this site, but at least one asset still names it. A link the site had stays retired, and Nexus links or creates nothing for it on its own. The asset keeps its project.',
    action:
      'Check the site of that asset in DATOMS. If DATOMS lists the site again, its link comes back on its own at the next catalogue run. If nothing needs to change, dismiss this item.',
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

export function reasonView(reason: string | null): ReasonView | null {
  if (reason === null) return null;
  return (
    REASONS[reason] ?? {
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

/**
 * What an admin reads when a confirm or dismiss is refused. The 409 cases of `POST /admin/link-todo/{id}/confirm`
 * (docs/10) are told apart by the API's own detail text; the detail is also shown as received.
 */
export function describeLinkProblem(error: unknown, action: 'confirm' | 'dismiss'): LinkProblem {
  const view = describeError(error);
  const detail = view.problemDetail;
  const withDetail = (p: Omit<LinkProblem, 'detail'>): LinkProblem =>
    detail ? { ...p, detail } : p;
  if (error instanceof ApiError && error.status === 409) {
    const d = (detail ?? '').toLowerCase();
    if (action === 'dismiss') {
      return withDetail({
        title: 'Already linked',
        message:
          'This item was linked in the meantime, so it cannot be dismissed. The list was refreshed.',
      });
    }
    if (d.includes('retired')) {
      return withDetail({
        title: 'The project is retired',
        message: `The suggested project has been retired since the suggestion was made. Restore it, or link the site to another project, ${IN_PROJECTS}.`,
      });
    }
    if (d.includes('no longer valid') || d.includes('exact-name') || d.includes('renamed')) {
      return withDetail({
        title: 'The suggestion is out of date',
        message: `The suggested project was renamed, or another project now has the same name, so the match no longer holds. Nothing was linked. Link the site to its project ${IN_PROJECTS}.`,
      });
    }
    if (d.includes('already linked') || d.includes('already has a link')) {
      return withDetail({
        title: 'Already linked',
        message: `This site id (or the suggested project) already has a link from this source, so nothing was added. If that link is wrong, unlink it first ${IN_PROJECTS}.`,
      });
    }
    if (d.includes('not open')) {
      return withDetail({
        title: 'Already handled',
        message: 'Someone else linked or dismissed this item. The list was refreshed.',
      });
    }
    if (d.includes('no suggested')) {
      return withDetail({
        title: 'No suggestion to confirm',
        message: 'The item no longer has a suggested project.',
      });
    }
    return withDetail({
      title: 'Not accepted',
      message: 'The item changed, so the link was not made. The list was refreshed.',
    });
  }
  if (view.kind === 'not-found') {
    return {
      title: 'No longer there',
      message: 'The item was not found. The list was refreshed.',
    };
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
