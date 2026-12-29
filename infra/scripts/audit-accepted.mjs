// The accepted advisories of `pnpm audit` stay narrow (P2-SYNC-MAIN). Used by the job `audit` of ci.yml and
// weekly-scan.yml only.
//
// pnpm-workspace.yaml `auditConfig.ignoreGhsas` hides an advisory everywhere: once an entry is there, a second
// copy of the package that arrives by another way (a new dependency of the API, say) is hidden too. This check
// reads the audit WITHOUT the ignore list and allows each accepted advisory only where it was accepted:
//
//   node infra/scripts/audit-accepted.mjs <audit.json> [pnpm-workspace.yaml] [pnpm-lock.yaml]
//
//   <audit.json>  the output of `pnpm audit --json --ignore-workspace` (the same lockfile, no ignore list)
//
// It also reads pnpm-lock.yaml itself (checkLockfile), so the guard does not rest on the registry's answer alone:
// the only copy of the package below the fixed version is the accepted one, only the accepted package depends on
// it, and it is reached from the workspace root only, through the accepted devDependency. The ops tests
// (audit-accepted.test.mjs, CI job `bicep`) run that part on every pull request too.
//
// It fails when: an ignored advisory has no entry in ACCEPTED below, or the other way round; an accepted
// advisory is reached by a path that is not the accepted one, in a package that is not the accepted one, or
// outside devDependencies; an accepted advisory is no longer reported (the entry is then stale: remove it);
// or the audit output cannot be read. After the re-check date it only warns: the date is for a person.
import { readFileSync } from 'node:fs';
import { argv, exit } from 'node:process';
import { pathToFileURL } from 'node:url';

/**
 * One entry per line of `auditConfig.ignoreGhsas`. A path of the audit is the chain of package names from the
 * workspace root (`.`) to the package with the problem.
 *   package  the package the advisory is about
 *   from     the direct dependency of the root that every path must start with
 *   through  the packages every path must end with, the last one being `package`
 *   version  the one version below `fixedIn` that pnpm-lock.yaml may hold
 *   fixedIn  the first version without the problem
 *   recheck  when a person looks again whether a fix can be taken (the same date as in pnpm-workspace.yaml)
 */
export const ACCEPTED = {
  'GHSA-qxc2-j82w-r537': {
    package: '@faker-js/faker',
    from: '@stoplight/prism-cli',
    through: ['postman-collection', '@faker-js/faker'],
    version: '5.5.3',
    fixedIn: '10.5.0',
    recheck: '2027-03-31',
  },
};

/** The advisory ids under `auditConfig.ignoreGhsas` of pnpm-workspace.yaml (no YAML reader: a plain list). */
export function ignoredAdvisories(workspaceText) {
  const lines = workspaceText.split(/\r?\n/);
  const start = lines.findIndex((line) => /^ {2}ignoreGhsas:\s*$/.test(line));
  if (start < 0) return [];
  const ids = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\s*(#.*)?$/.test(line)) continue;
    const entry = /^ {4}- (\S+)\s*$/.exec(line);
    if (!entry) break;
    ids.push(entry[1]);
  }
  return ids;
}

function pathProblem(path, rule) {
  const parts = String(path).split('>');
  if (parts[0] !== '.') return 'does not start at the workspace root';
  if (parts[1] !== rule.from) return `does not come from ${rule.from}`;
  const tail = parts.slice(-rule.through.length);
  if (parts.length < rule.through.length + 2 || tail.join('>') !== rule.through.join('>')) {
    return `does not end with ${rule.through.join(' > ')}`;
  }
  return null;
}

/**
 * The problems as texts (none: all is as accepted) and the warnings.
 * @param audit     the parsed output of `pnpm audit --json --ignore-workspace`
 * @param ignored   the ids of `auditConfig.ignoreGhsas`
 * @param today     `YYYY-MM-DD`
 */
export function checkAccepted(audit, ignored, today, accepted = ACCEPTED) {
  const problems = [];
  const warnings = [];
  if (!audit || typeof audit.advisories !== 'object' || audit.advisories === null) {
    return { problems: ['the audit output has no "advisories": did `pnpm audit --json` run?'], warnings };
  }
  for (const id of ignored) {
    if (!accepted[id]) problems.push(`${id} is ignored in pnpm-workspace.yaml but has no entry in ACCEPTED`);
  }
  for (const id of Object.keys(accepted)) {
    if (!ignored.includes(id)) problems.push(`${id} is in ACCEPTED but not in auditConfig.ignoreGhsas`);
  }
  const reported = Object.values(audit.advisories);
  for (const [id, rule] of Object.entries(accepted)) {
    const found = reported.filter((advisory) => advisory.github_advisory_id === id);
    if (found.length === 0) {
      problems.push(`${id} is no longer reported: remove it from auditConfig.ignoreGhsas and from ACCEPTED`);
      continue;
    }
    for (const advisory of found) {
      if (advisory.module_name !== rule.package) {
        problems.push(`${id} is about ${advisory.module_name}, accepted only for ${rule.package}`);
      }
      const findings = Array.isArray(advisory.findings) ? advisory.findings : [];
      const paths = findings.flatMap((finding) => (Array.isArray(finding.paths) ? finding.paths : []));
      if (paths.length === 0) problems.push(`${id} is reported without a path, so it cannot be checked`);
      for (const finding of findings) {
        if (finding.dev !== true) {
          problems.push(`${id}: ${rule.package} ${finding.version} is not only a devDependency`);
        }
      }
      for (const path of paths) {
        const problem = pathProblem(path, rule);
        if (problem) problems.push(`${id} is reached by a path that was not accepted (${problem}): ${path}`);
      }
    }
    if (today > rule.recheck) {
      warnings.push(`${id} was to be looked at again by ${rule.recheck}: can the fix be taken now?`);
    }
  }
  return { problems, warnings };
}

/**
 * pnpm-lock.yaml as far as the check needs it, without a YAML reader (the file is written by pnpm, always in one
 * form): what every importer (workspace package) depends on directly, and what every installed package depends on.
 */
export function readLockfile(lockText) {
  const importers = new Map(); // path -> [{ name, version, group }]
  const snapshots = new Map(); // 'name@version(peers)' -> ['name@version(peers)']
  const bare = (key) => key.replace(/^'(.*)'$/, '$1');
  let section = '';
  let entry = null;
  let group = '';
  let direct = null;
  for (const line of lockText.split(/\r?\n/)) {
    if (/^\S/.test(line)) {
      section = line.replace(/:.*$/, '');
      entry = null;
      continue;
    }
    if (section !== 'importers' && section !== 'snapshots') continue;
    const top = /^ {2}(\S.*?):(?: \{\})?$/.exec(line);
    if (top) {
      entry = bare(top[1]);
      (section === 'importers' ? importers : snapshots).set(entry, []);
      group = '';
      continue;
    }
    if (entry === null) continue;
    const head = /^ {4}(\w+):$/.exec(line);
    if (head) {
      group = head[1];
      continue;
    }
    if (!/^(dependencies|devDependencies|optionalDependencies)$/.test(group)) continue;
    if (section === 'snapshots') {
      const dependency = /^ {6}(\S+?): (\S+)$/.exec(line);
      if (dependency) snapshots.get(entry).push(`${bare(dependency[1])}@${bare(dependency[2])}`);
      continue;
    }
    const name = /^ {6}(\S+?):$/.exec(line);
    if (name) direct = bare(name[1]);
    const version = /^ {8}version: (\S+)$/.exec(line);
    if (version && direct) importers.get(entry).push({ name: direct, version: bare(version[1]), group });
  }
  return { importers, snapshots };
}

const below = (version, limit) => {
  const [a, b] = [version, limit].map((v) => v.split(/[.-]/).slice(0, 3).map(Number));
  for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return !(a[i] > b[i]); // not a number: counts as below
  return false;
};

/**
 * The problems that pnpm-lock.yaml itself shows, as texts. For every accepted advisory:
 *  - the only version of the package below the fixed one is the accepted version;
 *  - only the accepted package next to it (`through`) depends on that copy;
 *  - it is reached from the workspace root only, through the accepted devDependency only.
 */
export function checkLockfile(lockText, accepted = ACCEPTED) {
  const problems = [];
  const { importers, snapshots } = readLockfile(lockText);
  if (importers.size === 0 || snapshots.size === 0) return ['pnpm-lock.yaml has no importers or no snapshots'];
  const nameOf = (key) => key.slice(0, key.indexOf('@', 1));
  const versionOf = (key) => key.slice(key.indexOf('@', 1) + 1).replace(/\(.*$/, '');
  for (const [id, rule] of Object.entries(accepted)) {
    const copies = [...snapshots.keys()].filter((key) => nameOf(key) === rule.package);
    const old = copies.filter((key) => below(versionOf(key), rule.fixedIn));
    const oldVersions = [...new Set(old.map(versionOf))];
    if (oldVersions.length === 0) {
      problems.push(`${id}: pnpm-lock.yaml has no ${rule.package} below ${rule.fixedIn} any more: remove the entry`);
      continue;
    }
    if (oldVersions.join() !== rule.version) {
      problems.push(`${id}: ${rule.package} below ${rule.fixedIn} is ${oldVersions.join(', ')}, accepted is ${rule.version} only`);
    }
    const parent = rule.through.at(-2);
    for (const [key, dependencies] of snapshots) {
      if (dependencies.some((d) => old.includes(d)) && nameOf(key) !== parent) {
        problems.push(`${id}: ${key} depends on ${rule.package} ${rule.version}, accepted is ${parent} only`);
      }
    }
    // What reaches an old copy, from every direct dependency of every importer.
    const reaches = new Map();
    const reach = (key) => {
      if (old.includes(key)) return true;
      if (reaches.has(key)) return reaches.get(key);
      reaches.set(key, false); // a cycle ends here
      const found = (snapshots.get(key) ?? []).some(reach);
      reaches.set(key, found);
      return found;
    };
    const ways = [];
    for (const [path, dependencies] of importers) {
      for (const { name, version, group } of dependencies) {
        if (reach(`${name}@${version}`)) ways.push(`${path} > ${name} (${group})`);
      }
    }
    const only = `. > ${rule.from} (devDependencies)`;
    if (ways.join('; ') !== only) {
      problems.push(`${id}: ${rule.package} ${rule.version} is reached by "${ways.join('; ') || 'nothing'}", accepted is "${only}" only`);
    }
  }
  return problems;
}

function main([auditFile, workspaceFile = 'pnpm-workspace.yaml', lockFile = 'pnpm-lock.yaml']) {
  if (!auditFile) {
    console.error('usage: node infra/scripts/audit-accepted.mjs <audit.json> [pnpm-workspace.yaml] [pnpm-lock.yaml]');
    return 2;
  }
  let audit;
  try {
    audit = JSON.parse(readFileSync(auditFile, 'utf8'));
  } catch (error) {
    console.error(`The audit output ${auditFile} cannot be read as JSON: ${error.message}`);
    return 1;
  }
  const ignored = ignoredAdvisories(readFileSync(workspaceFile, 'utf8'));
  const { problems, warnings } = checkAccepted(audit, ignored, new Date().toISOString().slice(0, 10));
  problems.push(...checkLockfile(readFileSync(lockFile, 'utf8')));
  for (const warning of warnings) console.log(`::warning::${warning}`);
  for (const problem of problems) console.error(`::error::${problem}`);
  if (problems.length === 0) {
    console.log(`Accepted advisories are reached only as accepted: ${ignored.join(', ') || 'none'}.`);
  }
  return problems.length === 0 ? 0 : 1;
}

if (import.meta.url === pathToFileURL(argv[1] ?? '').href) exit(main(argv.slice(2)));
