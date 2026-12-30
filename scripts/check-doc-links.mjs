// pnpm docs:links (P2-DOCS): every relative markdown link and every backticked repository path in docs/ (and in
// the root markdown files) must point at a file or folder that exists. Reads files only: no network, no git.
//
// What is checked:
//  - links `[text](target)` and reference definitions `[label]: target`: a target that is not a web address, a
//    mail address or an anchor of the same page. It is read relative to the file it is in, as a markdown viewer
//    does (`#anchor` and `:line` are cut off). A target that is not valid percent-encoding is reported, not skipped.
//  - backticked paths `like/this.md`: a span with no space that starts with a top-level folder of the repository
//    (apps/, packages/, db/, docs/, infra/, scripts/, tools/, .github/, .claude/) or with ./ or ../, or that ends in
//    .md. It is found relative to the file, to docs/ or to the repository root (docs mix the three). A bare name
//    such as `S2.md` passes when a file of that name exists anywhere in docs/ or at the root.
//
// Not checked: spans with a pattern in them (`*`, `<`, `{`, `#`, `…`, `...`, `NNNN`, `S#`), docs/source/ (client
// inputs, read-only), and the spans listed in scripts/check-doc-links.allow.json. That file holds paths the docs name
// on purpose although they do not exist (a file a task will add, a build output, an old name told as history); each
// entry says why. Remove an entry when its file appears or its mention goes: `pnpm docs:links` (and its test) fail on
// such a stale entry. An entry marked `"untracked": true` is a git-ignored path (a build output, a report, the agents'
// worktrees) that exists in some checkouts and not in others: it is stale only when no doc mentions it any more.
// Names are compared with the case of the directory listing, so a wrong case fails on Windows as it does on Linux.
// Backticked paths in the plans and logs (docs/proposals/, docs/sprints/, docs/open-questions.md) are not checked by
// default: they name files a task was going to add, under the names of the day. `--all` lists them too, without
// failing on them (Q770). Their links are checked like every other link.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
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

/**
 * The relative link targets of one line: `[text](target)` and a reference definition `[label]: target`, without
 * web, mail and same-page anchors.
 */
export function linkTargets(line) {
  const out = [];
  const keep = (t) => !/^[a-z][a-z0-9+.-]*:/i.test(t) && !t.startsWith('#');
  // A footnote `[^1]: text` is not a link definition.
  const definition = /^\s{0,3}\[(?!\^)[^\]]+\]:\s*<?([^\s>]+)>?/.exec(line);
  if (definition) {
    if (keep(definition[1])) out.push(definition[1]);
    return out;
  }
  // Inline code is not a link: `[a](b)` inside backticks is text.
  const noCode = line.replace(/`[^`]*`/g, '');
  for (const m of noCode.matchAll(/\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
    if (keep(m[1])) out.push(m[1]);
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

/** The names in each folder, read once per run, for an existence check with the exact case on every platform. */
const listings = new Map();
function listing(dir) {
  if (!listings.has(dir)) {
    let names;
    try {
      names = new Set(readdirSync(dir));
    } catch {
      names = new Set();
    }
    listings.set(dir, names);
  }
  return listings.get(dir);
}

/** What a folder may hold that git does not track: a folder with only these is a leftover of a branch, not a file. */
const BUILD_LEFTOVERS = new Set(['node_modules', 'dist', '.turbo']);

/**
 * Whether `p` exists with exactly this case below `root` (outside `root`: whether it exists at all). With
 * `strictDirs`, a folder that holds nothing but `node_modules`, `dist` or `.turbo` does not count (the stale check:
 * an app removed on a branch leaves such a folder behind in a checkout, though git has no file there).
 */
function existsIn(root, p, strictDirs = false) {
  if (!existsSync(p)) return false;
  if (strictDirs && statSync(p).isDirectory() && [...listing(p)].every((name) => BUILD_LEFTOVERS.has(name))) {
    return false;
  }
  const rel = relative(root, p);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return true;
  let dir = root;
  for (const part of rel.split(sep)) {
    if (!listing(dir).has(part)) return false;
    dir = join(dir, part);
  }
  return true;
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
 * with `includeHistory`, and never a failure). With `mentions`, every backticked path is returned, found or not.
 */
export function checkDocs(root, allow = [], { includeHistory = false, mentions = false, strictDirs = false } = {}) {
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
      for (const raw of mentions ? [] : linkTargets(line)) {
        let target;
        try {
          target = decodeURIComponent(raw.replace(/[#?].*$/, '').replace(/:\d+(-\d+)?$/, ''));
        } catch {
          problems.push({ file: rel, line: i + 1, kind: 'link', target: `${raw} (not valid percent-encoding)` });
          continue;
        }
        if (target === '') continue;
        if (!existsIn(root, resolve(here, target))) {
          problems.push({ file: rel, line: i + 1, kind: 'link', target: raw });
        }
      }
      const history = HISTORY.some((h) => h.test(rel));
      if (history && !includeHistory) return;
      for (const target of backtickPaths(line)) {
        if (mentions) {
          problems.push({ file: rel, line: i + 1, kind: 'path', target, history });
          continue;
        }
        if (allowed.has(`${rel}|${target}`) || allowedAnywhere.has(target)) continue;
        const clean = target.replace(/\/$/, '');
        const found =
          existsIn(root, resolve(here, clean), strictDirs) ||
          existsIn(root, resolve(docs, clean), strictDirs) ||
          existsIn(root, resolve(root, clean), strictDirs) ||
          numberedDoc(docs, clean) ||
          (!clean.includes('/') && mdNames.has(clean));
        if (!found) problems.push({ file: rel, line: i + 1, kind: 'path', target, history });
      }
    });
  }
  return problems;
}

/**
 * The allow-list entries that must go, as `{ entry, why }`: an entry with no reason; a tracked entry whose path
 * exists now (a folder with only `node_modules`, `dist` or `.turbo` does not count) or that no living doc mentions any more; an `untracked` entry that no living doc mentions any more
 * (its path may exist in one checkout and not in another, so existing is not stale).
 */
export function staleAllowEntries(root, allow) {
  const missing = checkDocs(root, [], { strictDirs: true });
  const mentioned = checkDocs(root, [], { mentions: true });
  const out = [];
  for (const entry of allow) {
    const name = `${entry.file} ${entry.target}`;
    const matches = (p) => (entry.file === '*' || p.file === entry.file) && p.target === entry.target;
    if (!entry.why) out.push({ entry, why: `${name}: no reason given` });
    else if (entry.untracked) {
      if (!mentioned.some(matches)) out.push({ entry, why: `${name}: no longer mentioned; remove the entry` });
    } else if (!missing.some(matches)) {
      out.push({ entry, why: `${name}: exists now or is no longer mentioned; remove the entry` });
    }
  }
  return out;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const allowFile = join(root, 'scripts', 'check-doc-links.allow.json');
  const allow = existsSync(allowFile) ? JSON.parse(readFileSync(allowFile, 'utf8')).entries : [];
  const problems = checkDocs(root, allow, { includeHistory: process.argv.includes('--all') });
  for (const p of problems) console.log(`${p.file}:${p.line}  ${p.kind}${p.history ? ' (plan or log)' : ''}  ${p.target}`);
  const failures = problems.filter((p) => !p.history);
  const stale = staleAllowEntries(root, allow);
  for (const s of stale) console.log(`scripts/check-doc-links.allow.json  stale  ${s.why}`);
  if (failures.length > 0 || stale.length > 0) {
    console.error(
      `\n${failures.length} reference(s) in the docs point at nothing and ${stale.length} allow-list entries are ` +
        'stale. Fix the path, or, if the doc names it on purpose, add it with a reason to ' +
        'scripts/check-doc-links.allow.json; remove a stale entry.',
    );
    process.exit(1);
  }
  console.log('docs: every relative link and backticked repository path exists.');
}
