import { ApiError } from '../../../api/client';
import { describeError } from '../../../api/errors';

/**
 * Plain-language text for the `reason` codes the worker writes on a to-do item (ADR 0012 section 4,
 * docs/10). The code itself is always shown next to the text, and a code not listed here keeps its
 * words and says it is not explained, so a new worker reason never hides behind a guess.
 */
const REASONS: Record<string, { label: string; text: string }> = {
  site_not_linked: {
    label: 'Site not linked',
    text: 'The source reports this site, but no Nexus project is linked to it and nothing matched by name. Link it from the project page, or dismiss it.',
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
    text: 'More than one active project has this name (or another new site has the same name), so Nexus cannot choose. Link the site from the project it belongs to.',
  },
  previously_unlinked: {
    label: 'Previously unlinked',
    text: 'An administrator unlinked this site before, so Nexus does not link it again on its own.',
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
    text: 'The source no longer lists this site, but an asset still names it. A link it has stays retired, and nothing is linked or created for it automatically. Check the asset in the source, or dismiss this item.',
  },
  project_has_equipment: {
    label: 'Project kept: it still has equipment',
    text: 'The source no longer lists this site. Its project was kept because it still has equipment from another site, or equipment whose site is not known. Move that equipment to the project it belongs to, or link this project to another site. If the project should simply stay, dismiss this item.',
  },
  project_retired: {
    label: 'Linked project retired',
    text: 'The site is linked to a project that has been retired. Restore the project or link the site to another one.',
  },
  dismissed: {
    label: 'Dismissed',
    text: 'An administrator dismissed this item. Nothing is linked or created for it automatically.',
  },
  no_site: {
    label: 'Asset has no site',
    text: 'The source gives this asset no site, so it cannot join a project on its own. Assign it to a project in the admin projects screen.',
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

export function reasonView(reason: string | null): { label: string; text: string } | null {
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
        message:
          'The suggested project has been retired since the suggestion was made. Restore it in Admin, Projects, or link the site to another project.',
      });
    }
    if (d.includes('no longer valid') || d.includes('exact-name') || d.includes('renamed')) {
      return withDetail({
        title: 'The suggestion is out of date',
        message:
          'The suggested project was renamed, or another project now has the same name, so the match no longer holds. Nothing was linked. Link the site from the project instead.',
      });
    }
    if (d.includes('already linked') || d.includes('already has a link')) {
      return withDetail({
        title: 'Already linked',
        message:
          'This site id (or the suggested project) already has a link from this source, so nothing was added. Unlink it first if it is wrong.',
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
