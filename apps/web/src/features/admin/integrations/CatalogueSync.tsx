import { Link } from 'react-router';
import {
  catalogueSyncDetailsSchema,
  type CatalogueSitesDetails,
  type CatalogueSyncDetails,
  type CatalogueWarning,
  type CatalogueWarningCode,
  type IntegrationRun,
} from '@nexus/shared';
import { canManageLinking, useAccess } from '../../../auth';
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

/** What each warning code means and what to do, for the 24 h list (codes only, no counts). */
const WARNING_HELP: Record<CatalogueWarningCode, string> = {
  retire_blocked:
    'More assets disappeared from DATOMS than one run may retire, so no asset was retired. Check in DATOMS whether they were really removed before raising catalogue.retire_max_fraction.',
  incomplete_walk:
    'The DATOMS asset list did not arrive complete, so no asset was retired. The next run reads it again.',
  duplicate_ids:
    'DATOMS listed the same asset id more than once. Nexus kept the last one, and no asset was retired, because the list was not certain. If it keeps happening, ask DATOMS.',
  invalid_rows:
    'DATOMS sent assets that Nexus could not use, for example without a valid id. They were left out, and no asset was retired. If it keeps happening, ask DATOMS.',
  capped:
    'Nexus stopped reading the DATOMS asset list before its end, because it was longer than one run reads or its pages did not add up. No asset was retired. If it keeps happening, tell the Nexus team.',
  creation_capped:
    'More new sites needed a project than one run may create (linking.max_projects_created_per_run). The other sites wait in the linking list, and later runs continue.',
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
    'The DATOMS site list could not be read or stored. No site was retired. The next run tries again.',
  site_retire_blocked:
    'Sites were missing from the DATOMS list, but Nexus did not trust the list enough to retire them, so nothing was retired. The details of each run give the reason. If a site is gone for good, an administrator with all projects can retire it by hand: Linking, tab DATOMS sites, “Retire this site”.',
};

export const catalogueWarningHelp = (code: string): string | undefined =>
  Object.hasOwn(WARNING_HELP, code) ? WARNING_HELP[code as CatalogueWarningCode] : undefined;

type RetireBlocked = Extract<CatalogueWarning, { code: 'site_retire_blocked' }>;

/** Not for an empty list: that counts as no miss, so it makes no site retirable (Q131). */
const RETIRE_BY_HAND =
  'If a site is gone for good, an administrator with all projects can retire it by hand under Linking, DATOMS sites.';

function retireBlockedText(w: RetireBlocked): string {
  const sites = plural(w.wouldRetire, 'site');
  switch (w.reason) {
    case 'empty_walk':
      return `DATOMS sent an empty site list, although Nexus knows ${sites}. Nexus ignored the empty list: nothing was retired, and it does not count against any site. If it keeps happening, ask DATOMS.`;
    case 'over_cap':
      return `${sites} disappeared from DATOMS, more than one run may retire (${w.maxPerRun}); nothing was retired. Check DATOMS before raising catalogue.retire_max_sites_per_run. ${RETIRE_BY_HAND}`;
    case 'last_site':
      return `${sites} disappeared from DATOMS and no other known site would be left, so nothing was retired. Check in DATOMS whether the sites were really removed. ${RETIRE_BY_HAND}`;
    case 'no_overlap':
      return `${sites} disappeared from DATOMS, and the list holds none of the sites Nexus knew at that time, so nothing was retired. Check in DATOMS whether the site ids changed. ${RETIRE_BY_HAND}`;
    case undefined:
      return `${sites} disappeared from DATOMS; nothing was retired. The run gave no reason.`;
  }
}

/** "listed of total" as the run stored it. */
const listedOf = ({ listed, total }: CatalogueSitesDetails) =>
  `${listed} listed${total === null ? ' (DATOMS gave no total)' : ` of ${total}`}`;

/**
 * A failed step that still has the walk's counts: DATOMS gave the list, and storing it (or a step after that) failed.
 * Without counts the run does not say which of the two failed.
 */
const readNotStored = (sites: CatalogueSitesDetails | undefined) =>
  sites?.state === 'failed' && (sites.listed > 0 || sites.total !== null);

/** A share such as 0.05 as "5%", with at most one decimal. */
const percent = (fraction: number) => `${Math.round(fraction * 1000) / 10}%`;

/** One warning of the last run, with what that run counted. */
function warningText(w: CatalogueWarning, sites: CatalogueSitesDetails | undefined): string {
  switch (w.code) {
    case 'retire_blocked':
      return `${plural(w.wouldRetire, 'asset')} of ${w.active} disappeared from DATOMS (${percent(w.fraction)}), more than one run may retire (${percent(w.maxFraction)}); nothing was retired.`;
    case 'incomplete_walk':
      return `The asset list was not complete: ${w.seen} read${w.total === null ? ', and DATOMS gave no total' : ` of ${w.total}`}; no asset was retired.`;
    case 'duplicate_ids':
      return `${plural(w.count, 'row')} of the asset list repeated an asset id; the last row of each id was used.`;
    case 'invalid_rows':
      return `${plural(w.count, 'row')} of the asset list could not be used and ${w.count === 1 ? 'was' : 'were'} left out.`;
    case 'capped':
      return 'Reading the asset list stopped before its end.';
    case 'creation_capped':
      return `${plural(w.count, 'new site')} got no project in this run, because it reached its limit of new projects; later runs continue.`;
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
      return readNotStored(sites)
        ? `DATOMS gave the site list, but Nexus could not finish storing it (${w.errorCode}).`
        : `The site list could not be read or stored (${w.errorCode}).`;
    case 'sites_forbidden':
      return words(w.code);
  }
}

const NOT_READ: Record<Exclude<CatalogueSitesDetails['state'], 'read'>, string> = {
  forbidden: 'not allowed by the DATOMS key',
  disabled: 'switched off by the setting',
  failed: 'the site list could not be read or stored',
};

function SitesCounts({ sites }: { sites: CatalogueSitesDetails }) {
  if (readNotStored(sites)) {
    return (
      <>
        {listedOf(sites)}
        <span className="block">
          DATOMS gave the list, but Nexus could not finish storing it
          {sites.errorCode ? ` (${sites.errorCode})` : ''}. No site was retired.
        </span>
      </>
    );
  }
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
      {listedOf(sites)}, {sites.complete ? 'complete' : 'not complete'}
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
  const canOpenSites = canManageLinking(useAccess());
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
              <li key={`${w.code}-${i}`}>
                {warningText(w, details.sites)}
                {canOpenSites && w.code === 'site_retire_blocked' && w.reason !== 'empty_walk' ? (
                  <Link
                    to="/admin/linking?tab=sites&status=missing"
                    className="flex min-h-11 w-fit items-center font-medium underline underline-offset-2"
                  >
                    See the missing sites
                  </Link>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </Row>
    </>
  );
}
