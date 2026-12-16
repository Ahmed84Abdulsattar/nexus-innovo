import type { ProjectDetail } from '@nexus/shared';
import { Missing } from '../../../components/data/Missing';

/** More sites than this are folded away, so the line never pushes the map down the page. */
const INLINE_MAX = 3;

type SourceSite = NonNullable<ProjectDetail['sourceSites']>[number];
interface SourceGroup {
  /** The source's name as the API sent it, or null (an older API, or none stored). */
  source: string | null;
  sites: SourceSite[];
}

/** The sites by source, in the API's order. */
function bySource(sites: readonly SourceSite[]): SourceGroup[] {
  const groups = new Map<string | null, SourceSite[]>();
  for (const site of sites) {
    const source = site.sourceName?.trim() || null;
    groups.set(source, [...(groups.get(source) ?? []), site]);
  }
  return [...groups].map(([source, own]) => ({ source, sites: own }));
}

/** "DATOMS IoT Platform site", or "Source site" when the source has no name: never a name written here (Q180). */
const labelOf = (source: string | null, count: number) =>
  `${source ?? 'Source'} ${count === 1 ? 'site' : 'sites'}`;

function Site({ site, source }: { site: SourceSite; source: string | null }) {
  const who = source ?? 'The source';
  return (
    <>
      <bdi className="text-fg">{site.name ?? <Missing srLabel={`${who} gave no site name`} />}</bdi>
      <span aria-hidden="true"> · </span>
      <span className="sr-only">, site type </span>
      <bdi>{site.siteTypeName ?? <Missing srLabel={`${who} gave no site type`} />}</bdi>
    </>
  );
}

function SiteList({ source, sites }: SourceGroup) {
  return (
    <ul aria-label={labelOf(source, sites.length)} className="flex flex-col gap-0.5">
      {sites.map((site, i) => (
        <li key={i}>
          <Site site={site} source={source} />
        </li>
      ))}
    </ul>
  );
}

/** One source: a line for one site, a short list for more. */
function Group({ source, sites }: SourceGroup) {
  const only = sites.length === 1 ? sites[0] : undefined;
  return only ? (
    <p>
      {labelOf(source, 1)}: <Site site={only} source={source} />
    </p>
  ) : (
    <div>
      <p>{labelOf(source, sites.length)}:</p>
      <SiteList source={source} sites={sites} />
    </div>
  );
}

/**
 * The source site line under the project title (D21-06h, R-20): name and type of the project's own source sites, as
 * reported, "—" for a missing one, under the name of the source that gave them (Q180). Nothing at all when the project
 * has none (ADR 0014: no placeholder).
 */
export function SourceSites({ sites }: { sites: ProjectDetail['sourceSites'] }) {
  const groups = bySource(sites ?? []);
  const first = groups[0];
  if (!sites || !first) return null;
  const all = groups.map((group) => <Group key={group.source ?? ''} {...group} />);
  return (
    <div className="mt-1 flex flex-col gap-1 text-sm text-fg-muted [overflow-wrap:anywhere]">
      {sites.length <= INLINE_MAX ? (
        all
      ) : (
        <details className="group">
          <summary className="flex min-h-11 w-fit cursor-pointer list-none items-center gap-1.5 font-medium [&::-webkit-details-marker]:hidden">
            <svg
              aria-hidden="true"
              viewBox="0 0 16 16"
              className="size-4 shrink-0 transition-transform group-open:rotate-90 motion-reduce:transition-none"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="m6 3 5 5-5 5" />
            </svg>
            {labelOf(groups.length === 1 ? first.source : null, sites.length)} ({sites.length})
          </summary>
          {groups.length === 1 ? <SiteList {...first} /> : all}
        </details>
      )}
    </div>
  );
}
