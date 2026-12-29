// The accepted advisories of `pnpm audit` stay narrow (P2-SYNC-MAIN). Used by the job `audit` of ci.yml and
// weekly-scan.yml only.
//
// pnpm-workspace.yaml `auditConfig.ignoreGhsas` hides an advisory everywhere: once an entry is there, a second
// copy of the package that arrives by another way (a new dependency of the API, say) is hidden too. This check
// reads the audit WITHOUT the ignore list and allows each accepted advisory only where it was accepted:
//
//   node infra/scripts/audit-accepted.mjs <audit.json> [pnpm-workspace.yaml]
//
//   <audit.json>  the output of `pnpm audit --json --ignore-workspace` (the same lockfile, no ignore list)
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
 *   recheck  when a person looks again whether a fix can be taken (the same date as in pnpm-workspace.yaml)
 */
export const ACCEPTED = {
  'GHSA-qxc2-j82w-r537': {
    package: '@faker-js/faker',
    from: '@stoplight/prism-cli',
    through: ['postman-collection', '@faker-js/faker'],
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

function main([auditFile, workspaceFile = 'pnpm-workspace.yaml']) {
  if (!auditFile) {
    console.error('usage: node infra/scripts/audit-accepted.mjs <audit.json> [pnpm-workspace.yaml]');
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
  for (const warning of warnings) console.log(`::warning::${warning}`);
  for (const problem of problems) console.error(`::error::${problem}`);
  if (problems.length === 0) {
    console.log(`Accepted advisories are reached only as accepted: ${ignored.join(', ') || 'none'}.`);
  }
  return problems.length === 0 ? 0 : 1;
}

if (import.meta.url === pathToFileURL(argv[1] ?? '').href) exit(main(argv.slice(2)));
