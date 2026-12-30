// pnpm docs:links (P2-DOCS): every relative markdown link and every backticked repository path in docs/ (and in
// the root markdown files) must point at a file or folder that exists. Reads files only: no network, no git.
//
// What is checked:
//  - links `[text](target)`: a target that is not a web address, a mail address or an anchor of the same page.
//    It is read relative to the file it is in, as a markdown viewer does (`#anchor` and `:line` are cut off).
//  - backticked paths `like/this.md`: a span with no space that starts with a top-level folder of the repository
//    (apps/, packages/, db/, docs/, infra/, scripts/, tools/, .github/, .claude/) or with ./ or ../, or that ends in
//    .md. It is found relative to the file, to docs/ or to the repository root (docs mix the three). A bare name
//    such as `S2.md` passes when a file of that name exists anywhere in docs/ or at the root.
//
// Not checked: spans with a pattern in them (`*`, `<`, `{`, `#`, `…`, `...`, `NNNN`, `S#`), docs/source/ (client
// inputs, read-only), and the spans listed in scripts/check-doc-links.allow.json. That file holds paths the docs name
// on purpose although they do not exist (a file a task will add, a build output, an old name told as history); each
// entry says why. Remove an entry when its file appears or its mention goes.
// Backticked paths in the plans and logs (docs/proposals/, docs/sprints/, docs/open-questions.md) are not checked by
// default: they name files a task was going to add, under the names of the day. `--all` lists them too, without
// failing on them (Q770). Their links are checked like every other link.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const TOP_LEVEL = [
  'apps/',
  'packages/',
  'db/',
  'docs/',
  'infra/',
  'scripts/',
  'tools/',
  '.github/',
  '.claude/',
];
const PATTERN = /[*<>{}#…]|\.\.\.|NNNN|\$\{|\|/;
/** Plans and logs: their backticked paths are history (see the top of the file). */
const HISTORY = [/^docs\/proposals\//, /^docs\/sprints\//, /^docs\/open-questions\.md$/];

/** Every .md file under `dir`, skipping node_modules and the given folders (absolute paths). */
export function listMarkdown(dir, skip = []) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (name === 'node_modules' || skip.includes(full)) continue;
    const st = statSync(full);
    if (st.isDirectory()) out.push(...listMarkdown(full, skip));
    else if (name.endsWith('.md')) out.push(full);
  }
  return out;
}

/** The text outside fenced code blocks, with the line numbers kept (a fenced line becomes empty). */
export function stripFences(text) {
  let inFence = false;
  return text.split(/\r?\n/).map((line) => {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      return '';
    }
    return inFence ? '' : line;
  });
}

/** The relative link targets of one line: `[text](target)`, without web, mail and same-page anchors. */
export function linkTargets(line) {
  const out = [];
  // Inline code is not a link: `[a](b)` inside backticks is text.
  const noCode = line.replace(/`[^`]*`/g, '');
  for (const m of noCode.matchAll(/\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
    const t = m[1];
    if (/^[a-z][a-z0-9+.-]*:/i.test(t) || t.startsWith('#')) continue;
    out.push(t);
  }
  return out;
}

/** The backticked spans of one line that read as repository paths. */
export function backtickPaths(line) {
  const out = [];
  for (const m of line.matchAll(/`([^`\s]+)`/g)) {
    let p = m[1];
    if (PATTERN.test(p)) continue;
    // A trailing `:12`, `:12-30`, `#L12`, comma or full stop is not part of the path.
    p = p.replace(/[.,;:]+$/, '').replace(/:\d+(-\d+)?$/, '');
    if (p.includes('://') || p.startsWith('@')) continue;
    const isTop = TOP_LEVEL.some((t) => p.startsWith(t));
    const isRel = p.startsWith('./') || p.startsWith('../');
    const isMd = p.endsWith('.md') && !p.includes('=');
    if (isTop || isRel || isMd) out.push(p);
  }
  return out;
}

function exists(p) {
  return existsSync(p);
}

/** `docs/06`, `docs/07b` and `docs/adr/0005` are short for the numbered doc (`docs/06-database.md`). */
function numberedDoc(docs, p) {
  const m = /^(?:docs\/)?(adr\/)?(\d{2,4}[a-z]?)$/.exec(p);
  if (!m) return false;
  const dir = m[1] ? join(docs, 'adr') : docs;
  return readdirSync(dir).some((n) => n.startsWith(`${m[2]}-`) && n.endsWith('.md'));
}

/**
 * Checks the docs of the repository at `root`. Returns the problems: `{ file, line, kind, target, history }`, where
 * file is relative to root, kind is 'link' or 'path', and history is true for a path in a plan or a log (listed only
 * with `includeHistory`, and never a failure).
 */
export function checkDocs(root, allow = [], { includeHistory = false } = {}) {
  const docs = join(root, 'docs');
  const files = [
    ...listMarkdown(docs, [join(docs, 'source')]),
    ...readdirSync(root)
      .filter((n) => n.endsWith('.md'))
      .map((n) => join(root, n)),
  ];
  const mdNames = new Set([...listMarkdown(docs), ...files].map((f) => basename(f)));
  const allowed = new Set(allow.map((a) => `${a.file}|${a.target}`));
  const allowedAnywhere = new Set(allow.filter((a) => a.file === '*').map((a) => a.target));
  const problems = [];
  for (const file of files) {
    const rel = relative(root, file).split(sep).join('/');
    const here = dirname(file);
    const lines = stripFences(readFileSync(file, 'utf8'));
    lines.forEach((line, i) => {
      for (const raw of linkTargets(line)) {
        const target = decodeURIComponent(raw.replace(/[#?].*$/, '').replace(/:\d+(-\d+)?$/, ''));
        if (target === '') continue;
        if (!exists(resolve(here, target))) problems.push({ file: rel, line: i + 1, kind: 'link', target: raw });
      }
      const history = HISTORY.some((h) => h.test(rel));
      if (history && !includeHistory) return;
      for (const target of backtickPaths(line)) {
        if (allowed.has(`${rel}|${target}`) || allowedAnywhere.has(target)) continue;
        const clean = target.replace(/\/$/, '');
        const found =
          exists(resolve(here, clean)) ||
          exists(resolve(docs, clean)) ||
          exists(resolve(root, clean)) ||
          numberedDoc(docs, clean) ||
          (!clean.includes('/') && mdNames.has(clean));
        if (!found) problems.push({ file: rel, line: i + 1, kind: 'path', target, history });
      }
    });
  }
  return problems;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const allowFile = join(root, 'scripts', 'check-doc-links.allow.json');
  const allow = existsSync(allowFile) ? JSON.parse(readFileSync(allowFile, 'utf8')).entries : [];
  const problems = checkDocs(root, allow, { includeHistory: process.argv.includes('--all') });
  for (const p of problems) console.log(`${p.file}:${p.line}  ${p.kind}${p.history ? ' (plan or log)' : ''}  ${p.target}`);
  const failures = problems.filter((p) => !p.history);
  if (failures.length > 0) {
    console.error(
      `\n${failures.length} reference(s) in the docs point at nothing. Fix the path, or, if the doc names it on ` +
        'purpose, add it with a reason to scripts/check-doc-links.allow.json.',
    );
    process.exit(1);
  }
  console.log('docs: every relative link and backticked repository path exists.');
}
