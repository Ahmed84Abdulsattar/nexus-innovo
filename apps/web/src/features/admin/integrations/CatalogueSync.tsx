import { Link } from 'react-router';
import {
  catalogueSyncDetailsSchema,
  type CatalogueSitesDetails,
  type CatalogueSyncDetails,
  type CatalogueWarning,
  type CatalogueWarningCode,
  type IntegrationRun,
} from '@nexus/shared';
import { Dash, DETAILS_MISSING, plural, Row, words } from './format';

/**
 * The sites step and the warnings of the catalogue sync (D21-06h, ADR 0012 amendment), read from the typed `details`
 * of the last run and nothing else. No state is derived here: the note that DATOMS sites are not read appears only
 * when the run itself recorded it. The codes come from the shared schema, so a renamed code fails the type check.
 */

/** The typed details of a catalogue run, or null when the API sent none it could check. */
export function catalogueDetails(run: IntegrationRun | null): CatalogueSyncDetails | null {
  if (!run || run.detailsState !== 'ok' || run.details === null) return null;
  const parsed = catalogueSyncDetailsSchema.safeParse(run.details);
  return parsed.success ? parsed.data : null;
}

const SITES_OFF_TEXT = {
  sites_forbidden: {
    title: 'DATOMS sites are not read',
    body: 'The DATOMS key lacks the sites read permission (Q77). Sites still come from the asset list, and no site is retired.',
  },
  // The worker records no warning for this one, only the state of the sites step.
  disabled: {
    title: 'DATOMS sites are switched off',
    body: 'Turned off by the setting catalogue.sites_enabled. Sites still come from the asset list, and no site is retired.',
  },
} as const;
type SitesOffCode = keyof typeof SITES_OFF_TEXT;

/** Title, text and code when the last run recorded that it may not, or must not, read the site list; else null. */
export function sitesOff(details: CatalogueSyncDetails | null) {
  if (!details) return null;
  const forbidden =
    details.sites?.state === 'forbidden' ||
    details.warnings.some((w) => w.code === 'sites_forbidden');
  const code: SitesOffCode | null = forbidden
    ? 'sites_forbidden'
    : details.sites?.state === 'disabled'
      ? 'disabled'
      : null;
  return code === null ? null : { code, ...SITES_OFF_TEXT[code] };
}

/** What the warning codes about sites and projects mean and what to do, for the 24 h list (codes only, no counts). */
const WARNING_HELP: Partial<Record<CatalogueWarningCode, string>> = {
  projects_retired:
    'DATOMS stopped listing the site of these projects, so Nexus took the projects off the maps and lists. Nothing was deleted. If one should still be visible, check its site in DATOMS.',
  project_write_refused:
    'Nexus was not allowed to change these projects, for example because an administrator changed them at that moment. They were left as they are. Nothing to do unless it keeps happening.',
  project_write_busy:
    'These projects were being changed by someone else at that moment, so they were left as they are. The next run tries again. Nothing to do unless it keeps happening.',
  sites_forbidden: 'The DATOMS key may not read sites. Sites came from the asset list only.',
  sites_incomplete:
    'The DATOMS site list did not arrive complete, so no site was retired. The next run reads it again.',
  sites_failed:
    'The DATOMS site list could not be read. Sites came from the asset list, and no site was retired. The next run tries again.',
  site_retire_blocked:
    'Sites were missing from the DATOMS list, but Nexus did not trust the list enough to retire them, so nothing was retired. The details of each run give the reason.',
};

export const catalogueWarningHelp = (code: string): string | undefined =>
  Object.hasOwn(WARNING_HELP, code) ? WARNING_HELP[code as CatalogueWarningCode] : undefined;

type RetireBlocked = Extract<CatalogueWarning, { code: 'site_retire_blocked' }>;

function retireBlockedText(w: RetireBlocked): string {
  const sites = plural(w.wouldRetire, 'site');
  switch (w.reason) {
    case 'empty_walk':
      return `DATOMS sent an empty site list, although Nexus knows ${sites}. Nexus ignored the empty list: nothing was retired, and it does not count against any site. If it keeps happening, ask DATOMS.`;
    case 'over_cap':
      return `${sites} disappeared from DATOMS, more than one run may retire (${w.maxPerRun}); nothing was retired. Check DATOMS before raising catalogue.retire_max_sites_per_run.`;
    case 'last_site':
      return `${sites} disappeared from DATOMS and no other known site would be left, so nothing was retired. Check in DATOMS whether the sites were really removed.`;
    case 'no_overlap':
      return `${sites} disappeared from DATOMS, and the list holds none of the sites Nexus knew at that time, so nothing was retired. Check in DATOMS whether the site ids changed.`;
    case undefined:
      return `${sites} disappeared from DATOMS; nothing was retired. The run gave no reason.`;
  }
}

/** One warning of the last run, with what that run counted. */
function warningText(w: CatalogueWarning): string {
  switch (w.code) {
    case 'site_retire_blocked':
      return retireBlockedText(w);
    case 'projects_retired':
      return `${plural(w.count, 'project')} left the maps and lists, because DATOMS stopped listing the site.`;
    case 'project_write_refused':
      return `${plural(w.count, 'project')} could not be changed and ${w.count === 1 ? 'was' : 'were'} left as before.`;
    case 'project_write_busy':
      return `${plural(w.count, 'project')} ${w.count === 1 ? 'was' : 'were'} being changed by someone else; the next run tries again.`;
    case 'sites_incomplete':
      return `The site list was not complete: ${w.listed} listed${
        w.total === null ? ', and DATOMS gave no total' : ` of ${w.total}`
      }.`;
    case 'sites_failed':
      return `The site list could not be read (${w.errorCode}).`;
    default:
      return 'count' in w ? `${words(w.code)} (${w.count})` : words(w.code);
  }
}

const NOT_READ: Record<Exclude<CatalogueSitesDetails['state'], 'read'>, string> = {
  forbidden: 'not allowed by the DATOMS key',
  disabled: 'switched off by the setting',
  failed: 'the site list could not be read',
};

function SitesCounts({ sites }: { sites: CatalogueSitesDetails }) {
  // Nothing was read: the stored counts are placeholders (0), so they are not shown as if DATOMS had said them.
  if (sites.state !== 'read') {
    return (
      <Dash
        why="The site list was not read"
        note={`not read: ${NOT_READ[sites.state]}${sites.errorCode ? ` (${sites.errorCode})` : ''}`}
      />
    );
  }
  return (
    <>
      {sites.listed} listed
      {sites.total === null ? ' (DATOMS gave no total)' : ` of ${sites.total}`},{' '}
      {sites.complete ? 'complete' : 'not complete'}
      <span className="block">
        {sites.inserted} new, {sites.updated} changed, {sites.unchanged} unchanged,{' '}
        {sites.reappeared} came back, {sites.retired} retired, {sites.invalid} not usable
      </span>
      <Link
        to="/admin/linking?tab=sites"
        className="inline-flex min-h-11 items-center font-medium underline underline-offset-2"
      >
        See the DATOMS sites
      </Link>
    </>
  );
}

/** The catalogue rows of the card: the sites step and the warnings of the last run, with their counts in words. */
export function CatalogueSyncRows({ run }: { run: IntegrationRun | null }) {
  if (!run) {
    return (
      <Row label="Sites, last run">
        <Dash why="No catalogue run recorded" note="no run recorded" />
      </Row>
    );
  }
  const details = catalogueDetails(run);
  if (!details) {
    return (
      <Row label="Sites, last run">
        <Dash why="The last run has no readable details" note={DETAILS_MISSING[run.detailsState]} />
      </Row>
    );
  }
  return (
    <>
      <Row label="Sites, last run">
        {details.sites ? (
          <SitesCounts sites={details.sites} />
        ) : (
          <Dash why="The run recorded no sites step" note="no sites step recorded" />
        )}
      </Row>
      <Row label="Warnings, last run">
        {details.warnings.length === 0 ? (
          'None recorded'
        ) : (
          <ul className="flex flex-col gap-1">
            {details.warnings.map((w, i) => (
              <li key={`${w.code}-${i}`}>{warningText(w)}</li>
            ))}
          </ul>
        )}
      </Row>
    </>
  );
}
