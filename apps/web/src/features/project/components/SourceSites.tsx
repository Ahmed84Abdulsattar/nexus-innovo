import type { ProjectDetail } from '@nexus/shared';
import { Missing } from '../../../components/data/Missing';

/** More sites than this are folded away, so the line never pushes the map down the page. */
const INLINE_MAX = 3;

type SourceSite = NonNullable<ProjectDetail['sourceSites']>[number];

function Site({ site }: { site: SourceSite }) {
  return (
    <>
      <bdi className="text-fg">{site.name ?? <Missing srLabel="DATOMS gave no site name" />}</bdi>
      <span aria-hidden="true"> · </span>
      <span className="sr-only">, site type </span>
      <bdi>{site.siteTypeName ?? <Missing srLabel="DATOMS gave no site type" />}</bdi>
    </>
  );
}

/**
 * The "DATOMS site" line under the project title (D21-06h, R-20): name and type of the project's own source sites, as
 * reported, "—" for a missing one. Nothing at all when the project has none (ADR 0014: no placeholder).
 */
export function SourceSites({ sites }: { sites: ProjectDetail['sourceSites'] }) {
  const first = sites?.[0];
  if (!sites || !first) return null;
  if (sites.length === 1) {
    return (
      <p className="mt-1 text-sm text-fg-muted [overflow-wrap:anywhere]">
        DATOMS site: <Site site={first} />
      </p>
    );
  }
  const list = (
    <ul aria-label="DATOMS sites" className="flex flex-col gap-0.5">
      {sites.map((site, i) => (
        <li key={i}>
          <Site site={site} />
        </li>
      ))}
    </ul>
  );
  return (
    <div className="mt-1 text-sm text-fg-muted [overflow-wrap:anywhere]">
      {sites.length <= INLINE_MAX ? (
        <>
          <p>DATOMS sites:</p>
          {list}
        </>
      ) : (
        <details>
          <summary className="flex min-h-11 w-fit cursor-pointer items-center font-medium">
            DATOMS sites ({sites.length})
          </summary>
          {list}
        </details>
      )}
    </div>
  );
}
