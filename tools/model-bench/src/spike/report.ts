import { combine, levelZeroVerdict } from './shared/checks.js';
import { S10A_TOLERANCE_M } from './shared/geo.js';
import type {
  Finding,
  SpikeCsp,
  SpikeMeasure,
  SpikeNetwork,
  SpikePageResult,
  Verdict,
} from './shared/types.js';

/**
 * THE SPIKE'S MARKDOWN (P2-41a-PREP), pure: `spike:measure`'s own file (`<label>.md`), and `spike:report`'s one file
 * (`<label>.report.md`) that puts the measure, the page (both viewers), the network and the content security
 * policy together, with one PASS / FAIL / UNKNOWN per item. Ready to paste into Q681, Q761, Q762 and the acceptance
 * of P2-41a. Every value is as read: nothing is filled in.
 */

/** The budgets of 06 section 2.3 (office network, cold), in milliseconds: target and limit. */
/** The worker's switch of the Autodesk shape reader (Q764): NAMED here, never read. On only when S1 to S10 pass. */
export const SHAPE_READER_SWITCH = 'AUTODESK_SHAPE_READER_ENABLED';

export const OFFICE_BUDGET_MS = {
  firstVisible: [3_000, 5_000],
  full: [8_000, 12_000],
  anotherLevel: [2_000, 4_000],
} as const;

const esc = (text: string): string => text.replace(/\|/g, '\\|').replace(/\n/g, ' ');
const badge = (v: Verdict): string =>
  v === 'PASS' ? '**PASS**' : v === 'FAIL' ? '**FAIL**' : 'UNKNOWN';
const ms = (n: number | undefined): string =>
  n === undefined ? '—' : `${(n / 1000).toFixed(1)} s`;

export function findingsTable(findings: readonly Finding[]): string {
  const rows = findings.map(
    (f) => `| ${f.id} | ${esc(f.title)} | ${badge(f.verdict)} | ${esc(f.evidence.join(' '))} |`,
  );
  return ['| Item | What | Verdict | Evidence |', '| --- | --- | --- | --- |', ...rows].join('\n');
}

function suggestions(findings: readonly Finding[], extra: readonly string[]): string {
  const lines = [
    ...findings.flatMap((f) => (f.suggest ?? []).map((s) => `- ${f.id}: ${s}`)),
    ...extra.map((s) => `- ${s}`),
  ];
  return lines.length > 0 ? lines.join('\n') : '- None.';
}

export function measureMarkdown(m: SpikeMeasure): string {
  const t = m.target;
  return [
    `# Spike P2-41a: measure of \`${m.label}\``,
    '',
    `Measured ${m.measuredAt}. Source: ${t.source === 'bucket' ? `bucket \`${t.bucket?.bucketKey ?? '—'}\`, object \`${t.bucket?.objectKey ?? '—'}\`` : `Forma project ${t.forma?.projectName ?? t.forma?.projectExternalId ?? '—'}, \`${t.forma?.path ?? '—'}\` v${t.forma?.versionNo ?? '—'}`}. Region ${t.region}. Token: ${m.grant}.`,
    '',
    '## Findings',
    '',
    findingsTable(m.findings),
    '',
    '## Levels (AECModelData.json, through mapLevelData)',
    '',
    m.levelData.levels.length === 0
      ? '- None read.'
      : [
          '| Name | Guid | Elevation | Height | Storey |',
          '| --- | --- | --- | --- | --- |',
          ...m.levelData.levels.map(
            (l) =>
              `| ${esc(l.name)} | ${l.guid ?? '—'} | ${l.elevation ?? '—'} | ${l.height ?? '—'} | ${l.buildingStory ?? '—'} |`,
          ),
        ].join('\n'),
    '',
    '## Sheets and views (2D) and their levels',
    '',
    m.sheets.length === 0
      ? '- None.'
      : [
          '| Name | Guid | Kind | Levels |',
          '| --- | --- | --- | --- |',
          ...m.sheets.map(
            (s) =>
              `| ${esc(s.name)} | ${s.guid} | ${s.kind ?? '—'} | ${s.levelGuids.join(', ') || '—'} |`,
          ),
        ].join('\n'),
    '',
    '## Requests',
    '',
    ...Object.entries(m.calls.perRead).map(
      ([name, v]) => `- ${name}: ${v.requests} request(s), ${v.ms} ms.`,
    ),
    `- By class over the run: ${
      Object.entries(m.calls.byClass)
        .map(([k, v]) => `${k} ${v}`)
        .join(', ') || '—'
    }.`,
    `- Rate limit headers: ${
      Object.entries(m.calls.rateLimitHeaders)
        .map(([k, v]) => `${k}: ${v}`)
        .join(', ') || 'none'
    }.`,
    '',
    '## Suggested changes',
    '',
    suggestions(m.findings, m.suggestions.notes),
    '',
    `Raw files: ${m.rawFiles.map((f) => `out/spike/${m.label}/raw/${f}`).join(', ') || 'none written'} (this machine only).`,
    '',
  ].join('\n');
}

export interface ReportInputs {
  measure: SpikeMeasure;
  pages: SpikePageResult[];
  networks: SpikeNetwork[];
  csp: SpikeCsp | null;
}

/** The page's findings for one viewer. */
export function pageFindings(page: SpikePageResult): Finding[] {
  const tag = `(${page.viewerKey} ${page.viewerLoaded ?? page.viewerRequested})`;
  const out: Finding[] = [];
  const a = page.s10a;
  out.push({
    id: 'S10a',
    title: `Our corners against the viewer's lmvToLonLat ${tag}`,
    verdict:
      a.maxDistanceM === null ? 'UNKNOWN' : a.maxDistanceM <= S10A_TOLERANCE_M ? 'PASS' : 'FAIL',
    evidence: [
      `hasGeolocationData: ${a.hasGeolocationData ?? '—'}.`,
      a.maxDistanceM === null
        ? `No comparison${a.error ? `: ${a.error}` : ''}.`
        : `Largest corner distance ${a.maxDistanceM.toFixed(3)} m (limit ${S10A_TOLERANCE_M} m).`,
    ],
  });
  out.push({
    id: 'S10b',
    title: `Our outline on the satellite basemap, a person's look ${tag}`,
    verdict:
      page.s10b.verdict === 'right' ? 'PASS' : page.s10b.verdict === 'wrong' ? 'FAIL' : 'UNKNOWN',
    evidence: [`Verdict: ${page.s10b.verdict ?? 'not given'}.`, page.s10b.note || 'No note.'],
  });
  const zero = levelZeroVerdict(page.levels.rows);
  out.push({
    id: 'S7',
    title: `Floors stand at their elevations ${tag}`,
    verdict: zero.verdict,
    evidence: zero.evidence,
  });
  const matched = page.levels.rows.filter((r) => r.matchedBy === 'guid').length;
  out.push({
    id: 'P2-40 floors',
    title: `Floor isolation by our level list (LevelsExtension) ${tag}`,
    verdict: !page.levels.extensionLoaded
      ? 'FAIL'
      : page.levels.rows.length === 0
        ? 'UNKNOWN'
        : matched === page.levels.rows.length &&
            page.levels.rows.some((r) => r.isolationLooksRight === true) &&
            !page.levels.rows.some((r) => r.isolationLooksRight === false)
          ? 'PASS'
          : matched === 0
            ? 'FAIL'
            : 'UNKNOWN',
    evidence: [
      `Extension loaded: ${page.levels.extensionLoaded}${page.levels.error ? ` (${page.levels.error})` : ''}. Floors: ${page.levels.floors.length}.`,
      `Our levels matched by guid ${matched}, by name only ${page.levels.rows.filter((r) => r.matchedBy === 'name').length}, not ${page.levels.rows.filter((r) => r.matchedBy === 'none').length}.`,
    ],
  });
  const opened = page.sheets.rows.filter((r) => r.opened);
  out.push({
    id: 'P2-40 sheets',
    title: `The flip to a sheet or plan view ${tag}`,
    verdict:
      page.sheets.rows.length === 0
        ? 'UNKNOWN'
        : page.sheets.rows.some((r) => r.looksRight === false)
          ? 'FAIL'
          : opened.length > 0 && opened.some((r) => r.looksRight === true)
            ? 'PASS'
            : 'UNKNOWN',
    evidence: [
      `Opened ${opened.length} of ${page.sheets.rows.length}; times ${opened.map((r) => ms(r.ms)).join(', ') || '—'}.`,
    ],
  });
  const first = page.timings.firstPixelMs;
  const [target, limit] = OFFICE_BUDGET_MS.firstVisible;
  out.push({
    id: 'P2-41b time',
    title: `Time to the first picture (06 section 2.3, office cold: ${target / 1000} s target, ${limit / 1000} s limit) ${tag}`,
    verdict: first === undefined ? 'UNKNOWN' : first <= limit ? 'PASS' : 'FAIL',
    evidence: [
      `Script ${ms(page.timings.scriptMs)}, first picture ${ms(first)}, geometry ${ms(page.timings.geometryLoadedMs)}, levels ready ${ms(page.timings.levelsReadyMs)}. One run, on this network: a measure, not a proof.`,
    ],
  });
  out.push({
    id: 'Token margin',
    title: `The viewer's own token refresh margin ${tag}`,
    verdict: page.token.refreshMarginS === null ? 'UNKNOWN' : 'PASS',
    evidence: [
      `getAccessToken calls ${page.token.calls.length}; margin ${page.token.refreshMarginS ?? '—'} s before the end of the life given.`,
    ],
  });
  out.push({
    id: 'Q506 viewer',
    title: `Room geometry in the viewer ${tag}`,
    verdict: page.rooms.categoryWithGeometry ? 'PASS' : 'UNKNOWN',
    evidence: [
      page.rooms.categoryWithGeometry
        ? `${page.rooms.categoryWithGeometry}: ${page.rooms.objects ?? '—'} object(s) with geometry.`
        : 'No room category with geometry was found.',
    ],
  });
  return out;
}

const S_ITEMS = ['S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7', 'S8', 'S9', 'S10'] as const;

/** One verdict per S item over the measure and the pages; S1 to S3 and S10 rest on S10(a) and S10(b). */
export function sVerdicts(
  measure: SpikeMeasure,
  pages: readonly SpikePageResult[],
): Record<(typeof S_ITEMS)[number], Verdict> {
  const of = (id: string): Verdict | undefined =>
    measure.findings.find((f) => f.id === id)?.verdict;
  const pageOf = (id: string): Verdict[] =>
    pages.flatMap((p) =>
      pageFindings(p)
        .filter((f) => f.id === id)
        .map((f) => f.verdict),
    );
  const pinned = pages.filter((p) => p.viewerKey === 'pinned');
  const a = combine(
    ...pinned.flatMap((p) =>
      pageFindings(p)
        .filter((f) => f.id === 'S10a')
        .map((f) => f.verdict),
    ),
  );
  const b = combine(...pageOf('S10b'));
  const s10: Verdict =
    a === 'FAIL' || b === 'FAIL' ? 'FAIL' : a === 'PASS' && b === 'PASS' ? 'PASS' : 'UNKNOWN';
  // S1 to S3 are read as the viewer reads them when S10(a) passes on the pinned viewer; a FAIL of (a) fails them.
  const fromA = (id: string): Verdict => combine(of(id) === 'FAIL' ? 'FAIL' : undefined, a);
  return {
    S1: fromA('S1'),
    S2: fromA('S2'),
    S3: fromA('S3'),
    S4: of('S4') ?? 'UNKNOWN',
    S5: of('S5') ?? 'UNKNOWN',
    S6:
      of('S6') === 'FAIL'
        ? 'FAIL'
        : measure.suggestions.unsetPositions.length > 0
          ? 'PASS'
          : 'UNKNOWN',
    S7: combine(
      ...pinned.flatMap((p) =>
        pageFindings(p)
          .filter((f) => f.id === 'S7')
          .map((f) => f.verdict),
      ),
    ),
    S8: of('S8') === 'FAIL' ? 'FAIL' : b === 'PASS' ? 'PASS' : 'UNKNOWN',
    S9: of('S9') ?? 'UNKNOWN',
    S10: s10,
  };
}

export function reportMarkdown({ measure, pages, networks, csp }: ReportInputs): string {
  const s = sVerdicts(measure, pages);
  const allPass = S_ITEMS.every((id) => s[id] === 'PASS');
  const pinned = pages.find((p) => p.viewerKey === 'pinned');
  const preview = pages.find((p) => p.viewerKey === 'preview');
  const pageRows = pages.flatMap(pageFindings);
  const hosts = new Map<string, Set<string>>();
  for (const net of networks)
    for (const r of net.requests)
      (hosts.get(r.host) ?? hosts.set(r.host, new Set()).get(r.host)!).add(net.viewerKey);
  for (const page of pages)
    for (const h of page.network.hosts)
      (hosts.get(h.host) ?? hosts.set(h.host, new Set()).get(h.host)!).add(page.viewerKey);
  const sockets = [
    ...new Set([
      ...networks.flatMap((n) => n.webSockets),
      ...pages.flatMap((p) => p.network.webSockets),
    ]),
  ];
  const opening = pinned?.network.openingRequests ?? {};
  return [
    `# Spike P2-41a: report of \`${measure.label}\``,
    '',
    `Measure ${measure.measuredAt}; page runs: ${pages.map((p) => `${p.viewerKey} ${p.viewerLoaded ?? p.viewerRequested} (${p.savedAt})`).join(', ') || 'none'}.`,
    '',
    '## S1 to S10 (shape-transform.ts), for Q681 and Q761',
    '',
    '| Item | Verdict |',
    '| --- | --- |',
    ...S_ITEMS.map((id) => `| ${id} | ${badge(s[id])} |`),
    '',
    allPass
      ? `**Every S item passes: \`${SHAPE_READER_SWITCH}\` may be set to true (Q764), after the S6 signatures below are in \`UNSET_POSITIONS_LL84\`.**`
      : `\`${SHAPE_READER_SWITCH}\` stays false (Q764): not every S item passes.`,
    '',
    '## The measure',
    '',
    findingsTable(measure.findings),
    '',
    '## The page',
    '',
    pages.length === 0 ? '- The page was not run (`spike:page`).' : findingsTable(pageRows),
    '',
    '## Viewer 7 pinned against viewer 8 preview',
    '',
    pinned && preview
      ? [
          `- Loaded: ${pinned.viewerLoaded ?? '—'} against ${preview.viewerLoaded ?? '—'}.`,
          `- First picture: ${ms(pinned.timings.firstPixelMs)} against ${ms(preview.timings.firstPixelMs)}.`,
          `- Floors: ${pinned.levels.floors.length} against ${preview.levels.floors.length}; S10(a) largest distance ${pinned.s10a.maxDistanceM?.toFixed(3) ?? '—'} m against ${preview.s10a.maxDistanceM?.toFixed(3) ?? '—'} m.`,
          `- Errors: ${pinned.errors.length} against ${preview.errors.length}.`,
        ].join('\n')
      : '- Both viewers were not run.',
    '',
    '## Hosts and the content security policy (Q438)',
    '',
    ...[...hosts.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([host, by]) => `- \`${host}\` (${[...by].sort().join(', ')})`),
    `- WebSockets: ${sockets.length === 0 ? 'none seen' : sockets.map((w) => `\`${w}\``).join(', ')}.`,
    ...(csp
      ? [
          '',
          'Origins by directive, from the Report-Only policy:',
          '',
          ...Object.entries(csp.byDirective)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([d, origins]) => `- \`${d}\`: ${origins.map((o) => `\`${o}\``).join(' ')}`),
        ]
      : ['- No CSP reports were recorded.']),
    '',
    '## Requests of one opening (Q527)',
    '',
    Object.keys(opening).length === 0
      ? '- Not recorded.'
      : Object.entries(opening)
          .sort(([, a], [, b]) => b - a)
          .map(([cls, n]) => `- ${cls}: ${n}`)
          .join('\n'),
    '',
    '## Unset signatures for S6 (Q762)',
    '',
    measure.suggestions.unsetPositions.length === 0
      ? '- None given. Run `spike:measure` with `--location-unset` on a model whose Revit location was never set, and `--revit-default "lon,lat;…"` with the coordinates of Revit\'s Location dialog.'
      : measure.suggestions.unsetPositions
          .map((u) => `- [${u.lonLat[0]}, ${u.lonLat[1]}]: ${u.why}`)
          .join('\n'),
    '',
    '## Suggested changes',
    '',
    suggestions([...measure.findings, ...pageRows], measure.suggestions.notes),
    '',
    '## For the frontend',
    '',
    `- A dev URN: \`${measure.target.urn}\` (region ${measure.target.region}). It is the address of a model, not a secret; the token is served by the API.`,
    '',
  ].join('\n');
}
