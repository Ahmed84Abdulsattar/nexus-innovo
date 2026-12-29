// node --test infra/scripts/
// The accepted advisories of `pnpm audit` stay narrow (audit-accepted.mjs): the check allows an ignored advisory
// only on the path it was accepted for, both workflows run it, and the list here matches pnpm-workspace.yaml.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { ACCEPTED, checkAccepted, ignoredAdvisories } from './audit-accepted.mjs';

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
