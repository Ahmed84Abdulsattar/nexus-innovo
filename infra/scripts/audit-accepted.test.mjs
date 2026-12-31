// node --test infra/scripts/
// The accepted advisories of `pnpm audit` stay narrow (audit-accepted.mjs): the check allows an ignored advisory
// only on the path it was accepted for, both workflows run it, and the list here matches pnpm-workspace.yaml.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parse as parseYaml } from 'yaml';
import { ACCEPTED, checkAccepted, checkLockfile, ignoredAdvisories, readLockfile } from './audit-accepted.mjs';

const read = (path) =>
  readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');

const ID = 'GHSA-qxc2-j82w-r537';
const TODAY = '2026-12-29';
/** The two paths `pnpm audit --json --ignore-workspace` reports (2026-12-29). */
const PATHS = [
  '.>@stoplight/prism-cli>@stoplight/prism-http-server>@stoplight/prism-http>@stoplight/http-spec>postman-collection>@faker-js/faker',
  '.>@stoplight/prism-cli>@stoplight/prism-http>@stoplight/http-spec>postman-collection>@faker-js/faker',
];
const audit = (change = {}, finding = {}) => ({
  advisories: {
    1: {
      github_advisory_id: ID,
      module_name: '@faker-js/faker',
      severity: 'high',
      findings: [{ version: '5.5.3', paths: PATHS, dev: true, ...finding }],
      ...change,
    },
    2: { github_advisory_id: 'GHSA-aaaa-bbbb-cccc', module_name: 'other', findings: [] },
  },
  metadata: {},
});
const problemsOf = (...args) => checkAccepted(...args).problems;

test('P2-SYNC-MAIN: the accepted advisory passes only on the path it was accepted for', () => {
  assert.deepEqual(checkAccepted(audit(), [ID], TODAY), { problems: [], warnings: [] });

  const refused = {
    'another direct dependency brings the package': audit({}, { paths: [...PATHS, '.>some-tool>@faker-js/faker'] }),
    'an app brings the package': audit({}, { paths: ['apps__api>@faker-js/faker'] }),
    'the mock API brings it another way': audit({}, { paths: ['.>@stoplight/prism-cli>@faker-js/faker'] }),
    'the root itself depends on it': audit({}, { paths: ['.>@faker-js/faker'] }),
    'through postman-collection but not from the mock API': audit(
      {},
      { paths: ['.>newman>postman-collection>@faker-js/faker'] },
    ),
    'a second finding of the same advisory': {
      advisories: {
        ...audit().advisories,
        3: {
          github_advisory_id: ID,
          module_name: '@faker-js/faker',
          findings: [{ version: '9.0.0', paths: ['apps__web>@faker-js/faker'], dev: true }],
        },
      },
    },
    'not a devDependency': audit({}, { dev: false }),
    'another package under the same id': audit({ module_name: 'faker' }),
    'no path to check': audit({}, { paths: [] }),
    'no findings': audit({ findings: [] }),
    'no longer reported (a stale entry)': { advisories: { 2: audit().advisories[2] } },
    'not an audit output': { error: { code: 'ERR_PNPM_AUDIT_BAD_RESPONSE' } },
    'empty output': null,
  };
  for (const [name, output] of Object.entries(refused)) {
    assert.notDeepEqual(problemsOf(output, [ID], TODAY), [], name);
  }
});

test('P2-SYNC-MAIN: pnpm-lock.yaml holds the old faker only under postman-collection, only under the mock API', () => {
  const lock = read('pnpm-lock.yaml');
  assert.deepEqual(checkLockfile(lock), []);
  // The reader sees the file: every workspace package and the packages named below.
  const { importers, snapshots } = readLockfile(lock);
  assert.ok(importers.has('.') && importers.has('apps/api') && importers.has('apps/web'));
  assert.ok(importers.get('.').some((d) => d.name === '@stoplight/prism-cli' && d.group === 'devDependencies'));
  assert.deepEqual(snapshots.get('postman-collection@4.5.0').filter((d) => d.includes('faker')), ['@faker-js/faker@5.5.3']);
  assert.ok(snapshots.size > 500);

  /** One change of the lockfile: `from` must be there once. Made before the check runs. */
  const change = (from, to) => {
    assert.equal(lock.split(from).length - 1, 1, from);
    return lock.replace(from, () => to);
  };
  const snapshotsAt = lock.indexOf('\nsnapshots:\n');
  const inSnapshots = (from, to) => {
    const at = lock.indexOf(from, snapshotsAt);
    assert.ok(at > 0 && lock.indexOf(from, at + 1) < 0, from);
    return lock.slice(0, at) + to + lock.slice(at + from.length);
  };
  const refused = {
    'a second old version': inSnapshots("  '@faker-js/faker@5.5.3': {}\n", "  '@faker-js/faker@5.5.3': {}\n\n  '@faker-js/faker@9.9.0': {}\n"),
    'another old version in place of the accepted one': lock.replaceAll('@faker-js/faker@5.5.3', '@faker-js/faker@6.6.6').replaceAll("'@faker-js/faker': 5.5.3", "'@faker-js/faker': 6.6.6"),
    'a version just below the fix': inSnapshots("  '@faker-js/faker@5.5.3': {}\n", "  '@faker-js/faker@5.5.3': {}\n\n  '@faker-js/faker@10.4.9': {}\n"),
    'another package depends on the old copy': inSnapshots('  postman-url-encoder@3.0.5:\n    dependencies:\n', "  postman-url-encoder@3.0.5:\n    dependencies:\n      '@faker-js/faker': 5.5.3\n"),
    'the API depends on the old copy': change('\n  apps/api:\n    dependencies:\n', "\n  apps/api:\n    dependencies:\n      '@faker-js/faker':\n        specifier: 5.5.3\n        version: 5.5.3\n"),
    'the web app depends on postman-collection': change('\n  apps/web:\n    dependencies:\n', '\n  apps/web:\n    dependencies:\n      postman-collection:\n        specifier: 4.5.0\n        version: 4.5.0\n'),
    'the mock API becomes a dependency of the root': change('\n  .:\n    devDependencies:\n', '\n  .:\n    dependencies:\n'),
    'a second tool of the root brings it': change('\n  .:\n    devDependencies:\n', '\n  .:\n    devDependencies:\n      postman-collection:\n        specifier: 4.5.0\n        version: 4.5.0\n'),
    'the old copy is gone (a stale entry)': lock.replaceAll('@faker-js/faker@5.5.3', '@faker-js/faker@10.6.1').replaceAll("'@faker-js/faker': 5.5.3", "'@faker-js/faker': 10.6.1"),
    'not a lockfile': 'lockfileVersion: 9\n',
  };
  for (const [name, text] of Object.entries(refused)) {
    assert.notEqual(text, lock, name);
    assert.notDeepEqual(checkLockfile(text), [], name);
  }
  // A fixed copy elsewhere is no problem: the API's own faker 10.6.0 (the override) stays allowed.
  assert.deepEqual(checkLockfile(inSnapshots("  '@faker-js/faker@5.5.3': {}\n", "  '@faker-js/faker@5.5.3': {}\n\n  '@faker-js/faker@10.5.0': {}\n")), []);
});

test('P2-SYNC-MAIN: every ignored advisory has its accepted path, and the other way round', () => {
  assert.notDeepEqual(problemsOf(audit(), [ID, 'GHSA-aaaa-bbbb-cccc'], TODAY), [], 'ignored, no entry');
  assert.notDeepEqual(problemsOf(audit(), [], TODAY), [], 'entry, not ignored');

  const workspace = read('pnpm-workspace.yaml');
  assert.deepEqual(ignoredAdvisories(workspace), Object.keys(ACCEPTED));
  assert.deepEqual(ignoredAdvisories('packages:\n  - apps/*\n'), []);
  assert.deepEqual(
    ignoredAdvisories('auditConfig:\n  ignoreGhsas:\n    # why\n    - GHSA-1\n\n    - GHSA-2\nother: 1\n'),
    ['GHSA-1', 'GHSA-2'],
  );
  // The reason in pnpm-workspace.yaml names the same date to look again as the entry here.
  for (const [id, rule] of Object.entries(ACCEPTED)) {
    const at = workspace.indexOf(`    - ${id}`);
    const reason = workspace.slice(workspace.lastIndexOf('ignoreGhsas:', at), at);
    assert.match(rule.recheck, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(reason.includes(`Look again by ${rule.recheck}`), `${id}: the date in pnpm-workspace.yaml`);
    assert.ok(reason.includes('guarded by infra/scripts/audit-accepted.test.mjs'), `${id}: the guard is named`);
  }
});

/**
 * Review L2 of #33: pnpm takes audit settings from `auditConfig` of pnpm-workspace.yaml and from `pnpm.auditConfig`
 * of the root package.json. Only `ignoreGhsas` is guarded (audit-accepted.mjs), so any other setting, or a second
 * place, could hide an advisory unseen. Read with a YAML reader, so a flow list or a quoted key counts too.
 */
function auditConfigProblems(workspaceText, manifestText) {
  const problems = [];
  const workspace = parseYaml(workspaceText) ?? {};
  const keys = Object.keys(workspace.auditConfig ?? {});
  if (keys.some((key) => key !== 'ignoreGhsas')) {
    problems.push(`pnpm-workspace.yaml: auditConfig has ${keys.filter((key) => key !== 'ignoreGhsas').join(', ')}`);
  }
  const listed = workspace.auditConfig?.ignoreGhsas ?? [];
  if (JSON.stringify(listed) !== JSON.stringify(ignoredAdvisories(workspaceText))) {
    problems.push('pnpm-workspace.yaml: ignoreGhsas does not read the same as a plain list');
  }
  const manifest = JSON.parse(manifestText);
  if (manifest.pnpm?.auditConfig !== undefined) problems.push('package.json: pnpm.auditConfig');
  return problems;
}

test('P2-SYNC-MAIN review L2: the audit is set in one place, with the ignore list and nothing else', () => {
  assert.deepEqual(auditConfigProblems(read('pnpm-workspace.yaml'), read('package.json')), []);

  const list = 'auditConfig:\n  ignoreGhsas:\n    - GHSA-1\n';
  const manifest = '{"name": "x"}';
  assert.deepEqual(auditConfigProblems(list, manifest), []);
  assert.deepEqual(auditConfigProblems('packages:\n  - apps/*\n', manifest), []);
  const refused = {
    'another setting': [`${list}  ignoreCves:\n    - CVE-1\n`, manifest],
    'a quoted key': [`${list}  "ignoreGhsaS": []\n`, manifest],
    'a flow list': ['auditConfig:\n  ignoreGhsas: [GHSA-1]\n', manifest],
    'the settings in package.json': [list, '{"pnpm": {"auditConfig": {"ignoreGhsas": ["GHSA-2"]}}}'],
    'an empty block in package.json': [list, '{"pnpm": {"auditConfig": {}}}'],
  };
  for (const [name, [workspace, root]] of Object.entries(refused)) {
    assert.notDeepEqual(auditConfigProblems(workspace, root), [], name);
  }
});

test('P2-SYNC-MAIN: past the date to look again the check warns and does not fail', () => {
  assert.deepEqual(checkAccepted(audit(), [ID], '2027-03-31').warnings, []);
  const late = checkAccepted(audit(), [ID], '2027-04-01');
  assert.deepEqual(late.problems, []);
  assert.equal(late.warnings.length, 1);
});

test('P2-SYNC-MAIN: the job audit of both workflows runs the check on the audit without the ignore list', () => {
  for (const file of ['.github/workflows/ci.yml', '.github/workflows/weekly-scan.yml']) {
    const text = read(file);
    const start = text.indexOf('\n  audit:\n');
    assert.ok(start > 0, `${file}: job audit`);
    const next = /\n {2}[\w-]+:\n/.exec(text.slice(start + 1));
    const job = text.slice(start, next ? start + 1 + next.index : undefined);
    const audited = job.indexOf('- run: pnpm audit --audit-level high\n');
    const full = job.indexOf('pnpm audit --json --ignore-workspace > "$RUNNER_TEMP/audit.json" || true\n');
    const checked = job.indexOf('node infra/scripts/audit-accepted.mjs "$RUNNER_TEMP/audit.json"\n');
    assert.ok(audited > 0, `${file}: the audit itself`);
    assert.ok(full > audited && checked > full, `${file}: the check, after the audit, in this order`);
    assert.ok(!/continue-on-error/.test(job), `${file}: no step of the job may fail unseen`);
  }
});
