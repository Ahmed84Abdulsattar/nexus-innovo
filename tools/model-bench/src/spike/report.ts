import { combine, levelZeroVerdict } from './shared/checks.js';
import { S10A_TOLERANCE_M } from './shared/geo.js';
import type {
  Finding,
  SpikeCsp,
  SpikeMeasure,
  SpikeNetwork,
  SpikePageResult,
  Verdict,
  ViewerKey,
} from './shared/types.js';

/**
 * THE SPIKE'S MARKDOWN (P2-41a-PREP), pure: `spike:measure`'s own file (`<label>.md`), and `spike:report`'s one file
 * (`<label>.report.md`) that puts the measure, the page (both viewers), the network and the content security
 * policy together, with one PASS / FAIL / UNKNOWN per item. Ready to paste into Q681, Q761, Q762 and the acceptance
 * of P2-41a. Every value is as read: nothing is filled in.
 */

/** The worker's switch of the Autodesk shape reader (Q764): NAMED here, never read. On only when S1 to S10 pass. */
export const SHAPE_READER_SWITCH = 'AUTODESK_SHAPE_READER_ENABLED';

/** The budgets of 06 section 2.3 (office network, cold), in milliseconds: target and limit. */
export const OFFICE_BUDGET_MS = {
  firstVisible: [3_000, 5_000],
  full: [8_000, 12_000],
  anotherLevel: [2_000, 4_000],
} as const;

const esc = (text: string): string => text.replace(/\|/g, '\\|').replace(/\n/g, ' ');
const badge = (v: Verdict): string => (v === 'PASS' || v === 'FAIL' ? `**${v}**` : v);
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

/** The ids and titles of the page's items, in the order of `pageFindings`. */
const PAGE_ITEMS: readonly [string, string][] = [
  ['S10a', "Our corners against the viewer's lmvToLonLat"],
  ['S10b', "Our outline on the satellite basemap, a person's look"],
  ['S7', 'Floors stand at their elevations'],
  ['P2-40 floors', 'Floor isolation by our level list (LevelsExtension)'],
  ['P2-40 sheets', 'The flip to a sheet or plan view'],
  ['P2-41b time', 'Time to the first picture (06 section 2.3)'],
  ['Token margin', "The viewer's own token refresh margin"],
  ['Q506 viewer', 'Room geometry in the viewer'],
];

/** The page's findings for one viewer. */
export function pageFindings(page: SpikePageResult): Finding[] {
  const tag = `(${page.viewerKey} ${page.viewerLoaded ?? page.viewerRequested})`;
  // A page that stopped before the levels step measured none of its items: each is UNKNOWN, never a FAIL.
  const stoppedEarly =
    page.viewerLoaded === null ||
    (page.stoppedAt !== null && page.stoppedAt !== undefined && page.stoppedAt !== 'checks');
  if (stoppedEarly) {
    const why =
      page.viewerLoaded === null
        ? 'The viewer did not load (the page saved a minimal result).'
        : `The viewer did not load the model: the page stopped at the ${page.stoppedAt} step, before the levels.`;
    const errors = page.errors.slice(0, 3).map((e) => `Error: ${e}`);
    return PAGE_ITEMS.map(([id, title]) => ({
      id,
      title: `${title} ${tag}`,
      verdict: 'UNKNOWN' as const,
      evidence: [why, ...errors],
    }));
  }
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
    verdict: page.token.refreshMarginS === null ? 'UNKNOWN' : 'MEASURED',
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
export type SItem = (typeof S_ITEMS)[number];

/** The smallest plan angle that tests the angle path (S3), in degrees: below it a wrong sign or unit is invisible. */
export const S3_MIN_ANGLE_DEG = 0.01;

/** What each S item still needs when it does not pass: named in the report's gate. */
const S_NEEDS: Record<SItem, string> = {
  S1: 'S1 needs S10(a) PASS on the pinned viewer.',
  S2: 'S2 needs a model with a refPointTransform in metadata.json, and S10(a) PASS on it.',
  S3: `S3 needs a model without a matrix and with a non-zero angle (|angleToTrueNorth| > ${S3_MIN_ANGLE_DEG}), and S10(a) PASS on it.`,
  S4: 'S4 needs spike:measure on a model with an SVF box and a known unit.',
  S5: 'S5 needs spike:measure on a model with an SVF pack.',
  S6: 'S6 needs a model measured with --location-unset whose placement is refused as unset (unset_location or no_position): add the suggested signatures to UNSET_POSITIONS_LL84 and measure again.',
  S7: "S7 needs the pinned page's floor heights against the level elevations.",
  S8: 'S8 needs S10(b) PASS (a person on the satellite basemap).',
  S9: 'S9 needs spike:measure on a model with AECModelData.json and an SVF pack.',
  S10: 'S10 needs S10(a) and S10(b) PASS.',
};

/** One model's S verdicts, over its measure and its pages. */
export function sVerdicts(
  measure: SpikeMeasure,
  pages: readonly SpikePageResult[],
): Record<SItem, Verdict> {
  const of = (id: string): Verdict | undefined =>
    measure.findings.find((f) => f.id === id)?.verdict;
  const pageOf = (id: string, only?: ViewerKey): Verdict[] =>
    pages
      .filter((p) => only === undefined || p.viewerKey === only)
      .flatMap((p) =>
        pageFindings(p)
          .filter((f) => f.id === id)
          .map((f) => f.verdict),
      );
  const a = combine(...pageOf('S10a', 'pinned'));
  const b = combine(...pageOf('S10b'));
  const s10: Verdict =
    a === 'FAIL' || b === 'FAIL' ? 'FAIL' : a === 'PASS' && b === 'PASS' ? 'PASS' : 'UNKNOWN';
  const failedOr = (id: string, otherwise: Verdict): Verdict =>
    of(id) === 'FAIL' ? 'FAIL' : otherwise;
  // S2 is the matrix path and S3 the angle path of shape-transform.ts: S10(a) tests only the path THIS model takes.
  const hasMatrix = Array.isArray(measure.svf.refPointTransform);
  const angle = measure.svf.angleToTrueNorth;
  const anglePath =
    !hasMatrix &&
    measure.svf.refPointTransform === undefined &&
    typeof angle === 'number' &&
    Math.abs(angle) > S3_MIN_ANGLE_DEG;
  return {
    S1: failedOr('S1', a),
    S2: failedOr('S2', hasMatrix ? a : 'UNKNOWN'),
    S3: failedOr('S3', anglePath ? a : 'UNKNOWN'),
    S4: of('S4') ?? 'UNKNOWN',
    S5: of('S5') ?? 'UNKNOWN',
    S6: of('S6') ?? 'UNKNOWN',
    S7: combine(...pageOf('S7', 'pinned')),
    S8: failedOr('S8', b === 'PASS' ? 'PASS' : 'UNKNOWN'),
    S9: of('S9') ?? 'UNKNOWN',
    S10: s10,
  };
}

/** The S verdicts over several models: per item, a FAIL on any model fails it, else a PASS on any model passes it. */
export function combinedSVerdicts(models: readonly ReportInputs[]): {
  verdicts: Record<SItem, Verdict>;
  failedOn: Record<SItem, string[]>;
  passedOn: Record<SItem, string[]>;
} {
  const each = models.map((m) => ({ label: m.measure.label, s: sVerdicts(m.measure, m.pages) }));
  const pick = (id: SItem, v: Verdict): string[] =>
    each.filter((e) => e.s[id] === v).map((e) => e.label);
  const verdicts = {} as Record<SItem, Verdict>;
  const failedOn = {} as Record<SItem, string[]>;
  const passedOn = {} as Record<SItem, string[]>;
  for (const id of S_ITEMS) {
    verdicts[id] = combine(...each.map((e) => e.s[id]));
    failedOn[id] = pick(id, 'FAIL');
    passedOn[id] = pick(id, 'PASS');
  }
  return { verdicts, failedOn, passedOn };
}

/** The gate of Q764, in words: may the switch be set, and if not, what is missing or failed. */
export function gateText(models: readonly ReportInputs[]): string {
  const { verdicts, failedOn } = combinedSVerdicts(models);
  const missing = S_ITEMS.filter((id) => verdicts[id] !== 'PASS');
  if (missing.length === 0) {
    return `**Every S item passes over ${models.map((m) => `\`${m.measure.label}\``).join(', ')}: \`${SHAPE_READER_SWITCH}\` may be set to true (Q764).**`;
  }
  return [
    `\`${SHAPE_READER_SWITCH}\` stays false (Q764). Still missing:`,
    '',
    ...missing.map((id) =>
      verdicts[id] === 'FAIL'
        ? `- ${id} FAILS on ${failedOn[id].map((l) => `\`${l}\``).join(', ')}: see "Suggested changes".`
        : `- ${S_NEEDS[id]}`,
    ),
  ].join('\n');
}

/**
 * `spike:report`'s file: the S items over every model given (`--label a --label b`: the matrix path and the angle
 * path are usually two models), the gate of Q764, then each model's own sections.
 */
export function reportMarkdown(models: readonly ReportInputs[]): string {
  if (models.length === 0) throw new Error('reportMarkdown needs at least one model.');
  const { verdicts } = combinedSVerdicts(models);
  const each = models.map((m) => sVerdicts(m.measure, m.pages));
  const labels = models.map((m) => m.measure.label);
  return [
    `# Spike P2-41a: report of ${labels.map((l) => `\`${l}\``).join(', ')}`,
    '',
    '## S1 to S10 (shape-transform.ts), for Q681 and Q761',
    '',
    `| Item | ${labels.map((l) => `\`${l}\``).join(' | ')} | Over all |`,
    `| --- | ${labels.map(() => '---').join(' | ')} | --- |`,
    ...S_ITEMS.map(
      (id) => `| ${id} | ${each.map((s) => badge(s[id])).join(' | ')} | ${badge(verdicts[id])} |`,
    ),
    '',
    gateText(models),
    '',
    ...models.map(modelSections),
  ].join('\n');
}

function modelSections({ measure, pages, networks, csp }: ReportInputs): string {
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
    `# Model \`${measure.label}\``,
    '',
    `Measure ${measure.measuredAt}; page runs: ${pages.map((p) => `${p.viewerKey} ${p.viewerLoaded ?? p.viewerRequested} ${p.format ?? ''} (${p.savedAt})`).join(', ') || 'none'}.`,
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
      : [
          ...measure.suggestions.unsetPositions.map(
            (u) => `- [${u.lonLat[0]}, ${u.lonLat[1]}]: ${u.why}`,
          ),
          '- Suggestions only: S6 counts once they are in `UNSET_POSITIONS_LL84` and a model with `--location-unset` is measured again.',
        ].join('\n'),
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
