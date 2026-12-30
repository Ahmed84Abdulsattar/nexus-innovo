// node --test infra/scripts/*.test.mjs    (no GitHub, no Azure, no Docker)
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse as parseToml } from 'smol-toml';
import { parse as parseYaml } from 'yaml';
import { fillConfig } from './fill-web-config.mjs';
import {
  checkImages,
  checkWeb,
  createChecks,
  devImages,
  releasedImages,
  webInfo,
} from './release-checks.mjs';

const REPO = 'owner/nexus';
const OLD = 'a'.repeat(40);
const SHA = 'b'.repeat(40);
const MAIN = 'c'.repeat(40);

/** Changes one field of a deep copy: set(object, 'a.b', value). */
function set(object, path, value) {
  const copy = structuredClone(object);
  const keys = path.split('.');
  const last = keys.pop();
  keys.reduce((o, k) => o[k], copy)[last] = value;
  return copy;
}

const run = (path, event) => ({
  path,
  event,
  status: 'completed',
  conclusion: 'success',
  head_branch: 'main',
  head_sha: SHA,
  head_repository: { full_name: REPO },
});
const github = () => ({
  'environments/prod': {
    can_admins_bypass: false,
    deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
    protection_rules: [
      { type: 'branch_policy' },
      { type: 'required_reviewers', prevent_self_review: true, reviewers: [{ type: 'User' }] },
    ],
  },
  'environments/prod/deployment-branch-policies': {
    total_count: 1,
    branch_policies: [{ name: 'main', type: 'branch' }],
  },
  'actions/runs/77': run('.github/workflows/deploy-dev.yml', 'workflow_dispatch'),
  'git/ref/heads/main': { object: { sha: MAIN } },
  [`compare/${SHA}...${MAIN}?per_page=1`]: { status: 'ahead' },
  [`actions/workflows/ci.yml/runs?head_sha=${SHA}&event=push&branch=main&status=success&per_page=100`]:
    { workflow_runs: [run('.github/workflows/ci.yml', 'push')] },
});
const CI = Object.keys(github()).at(-1);
const COMPARE = `compare/${SHA}...${MAIN}?per_page=1`;

function checks(answers, variables = {}, az = () => '') {
  return createChecks({
    gh: (path) => {
      const answer = answers[path.replace(`repos/${REPO}/`, '')];
      if (answer === undefined) throw new Error(`HTTP 404 ${path}`);
      return answer;
    },
    az,
    variables: {
      GITHUB_REPOSITORY: REPO,
      GITHUB_REF: 'refs/heads/main',
      GITHUB_SHA: SHA,
      DEV_RUN_ID: '77',
      GITHUB_ACTOR: 'someone',
      ...variables,
    },
    log: () => undefined,
  });
}
const changed = (key, path, value) => ({ ...github(), [key]: set(github()[key], path, value) });

test('H1: a real dev run of main is accepted, and the approver sees the choices', () => {
  const { sha, summary } = checks(github(), {
    SKIP_MIGRATIONS: 'true',
    CONFIRM_DATABASE: 'nexus',
  }).prodRun();
  assert.equal(sha, SHA);
  for (const text of [SHA, '| 77 |', 'YES: this is a way back', '**nexus:']) {
    assert.ok(summary.includes(text), text);
  }
});

test('H1: a forged or wrong dev run is refused', () => {
  const key = 'actions/runs/77';
  const cases = [
    [changed(key, 'event', 'push'), /not started by hand/],
    [changed(key, 'event', 'pull_request'), /not started by hand/],
    [changed(key, 'head_repository.full_name', 'stranger/nexus'), /another repository/],
    [changed(key, 'head_repository', null), /another repository/],
    [changed(key, 'head_branch', 'feature'), /branch main/],
    [changed(key, 'conclusion', 'failure'), /did not succeed/],
    [changed(key, 'path', '.github/workflows/other.yml'), /deploy-dev\.yml/],
    // A tag named main: the name fits, but the commit is not on the branch.
    [changed(COMPARE, 'status', 'diverged'), /not on the branch main/],
    [changed(COMPARE, 'status', 'behind'), /not on the branch main/],
    [changed(CI, 'workflow_runs', []), /ci\.yml has not passed/],
    [changed(CI, 'workflow_runs.0.event', 'pull_request'), /ci\.yml has not passed/],
    [changed(CI, 'workflow_runs.0.head_sha', OLD), /ci\.yml has not passed/],
    [changed(CI, 'workflow_runs.0.head_repository.full_name', 'x/y'), /ci\.yml has not passed/],
  ];
  for (const [answers, message] of cases) {
    assert.throws(() => checks(answers).prodRun(), message);
  }
  const inputs = [
    [{ GITHUB_REF: 'refs/tags/main' }, /from the branch main/],
    [{ DEV_RUN_ID: '77/../78' }, /must be a number/],
    [{ CONFIRM_DATABASE: 'x | y' }, /plain name/],
  ];
  for (const [variables, message] of inputs) {
    assert.throws(() => checks(github(), variables).prodRun(), message);
  }
});

test('H1: deploy-dev needs main and a passed CI too', () => {
  checks(github()).devCommit();
  assert.throws(() => checks(changed(COMPARE, 'status', 'diverged')).devCommit(), /not on/);
  assert.throws(() => checks(changed(CI, 'workflow_runs', [])).devCommit(), /has not passed/);
  const tag = { GITHUB_REF: 'refs/tags/main' };
  assert.throws(() => checks(github(), tag).devCommit(), /from the branch main/);
});

test('H1: images come from the one registry the prod environment names', () => {
  const image = (app, registry = 'crnexusdev') =>
    `${registry}.azurecr.io/nexus-${app}@sha256:${'1'.repeat(64)}`;
  const images = { api: image('api'), worker: image('worker'), migrate: image('migrate') };
  const variables = { SHA, SOURCE_REGISTRY_NAME: 'crnexusdev' };
  assert.equal(devImages(JSON.stringify({ sha: SHA, images }), variables).length, 3);
  for (const release of [
    { sha: OLD, images },
    { sha: SHA },
    { sha: SHA, images: { ...images, api: image('api', 'crnexusdevevil') } },
    { sha: SHA, images: { ...images, api: image('worker') } },
  ]) {
    assert.throws(() => devImages(JSON.stringify(release), variables));
  }
  assert.throws(() => devImages(JSON.stringify({ sha: SHA, images }), { SHA }), /registry name/);
});

test('M1: an environment without the full protection is refused', () => {
  checks(github()).environment('prod');
  const env = 'environments/prod';
  const policies = `${env}/deployment-branch-policies`;
  const second = [
    { name: 'main', type: 'branch' },
    { name: 'x', type: 'branch' },
  ];
  const cases = [
    [{ ...github(), [env]: undefined }, /does not exist/],
    [changed(env, 'deployment_branch_policy', null), /Selected branches/],
    [changed(env, 'deployment_branch_policy.protected_branches', true), /Selected branches/],
    [changed(policies, 'branch_policies.0.name', '*'), /the branch main/],
    [changed(policies, 'branch_policies.0.type', 'tag'), /the branch main/],
    [{ ...github(), [policies]: { total_count: 2, branch_policies: second } }, /the branch main/],
    [changed(env, 'protection_rules', []), /no required reviewers/],
    [changed(env, 'protection_rules.1.reviewers', []), /no required reviewers/],
    [changed(env, 'protection_rules.1.prevent_self_review', false), /self-review/],
    [changed(env, 'can_admins_bypass', true), /bypass/],
    [changed(env, 'can_admins_bypass', undefined), /bypass/],
  ];
  for (const [answers, message] of cases) {
    assert.throws(() => checks(answers).environment('prod'), message);
  }
  assert.throws(() => checks(github()).environment('test'));
});

test('L2: an older commit needs skip_migrations, a newer one must not have it', () => {
  const direction = (status, skip, { tags = [`${OLD}-12-1`], image } = {}) =>
    checks(
      { [`compare/${OLD}...${SHA}?per_page=1`]: { status } },
      {
        ENVIRONMENT: 'prod',
        REGISTRY_NAME: 'crnexusprod',
        SHA,
        SKIP_MIGRATIONS: String(skip),
      },
      (args) =>
        args[0] === 'acr'
          ? JSON.stringify(tags)
          : `${image ?? `crnexusprod.azurecr.io/nexus-migrate@sha256:${'2'.repeat(64)}`}\n`,
    ).direction();
  direction('ahead', false);
  direction('behind', true);
  direction('ahead', false, { tags: [`${SHA}-12-1`] });
  direction('ahead', true, { tags: [`${SHA}-12-1`] });
  assert.throws(() => direction('behind', false), /OLDER than the database/);
  assert.throws(() => direction('ahead', true), /NEWER than the database/);
  assert.throws(() => direction('diverged', true), /not in one line/);
  assert.throws(() => direction('ahead', false, { tags: ['latest', OLD] }), /nobody can tell/);
  assert.throws(() => direction('ahead', false, { tags: null }), /nobody can tell/);
  assert.throws(() => direction('ahead', false, { image: 'mcr.example/x' }), /first deploy/);
});

function inFolder(use) {
  const folder = mkdtempSync(join(tmpdir(), 'nexus-checks-'));
  try {
    return use(folder);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** Writes <folder>/<app>/<app>.tar as `docker save` does, and returns the checksums. */
function saveImages(folder, change = () => undefined) {
  const sums = {};
  for (const app of ['api', 'worker', 'migrate']) {
    const work = join(folder, 'work', app);
    const target = join(folder, app);
    mkdirSync(work, { recursive: true });
    mkdirSync(target);
    const tag = `nexus-${app}:${SHA}`;
    const files = {
      'manifest.json': [{ Config: 'x', RepoTags: [tag], Layers: [] }],
      'index.json': {
        manifests: [{ annotations: { 'io.containerd.image.name': `docker.io/library/${tag}` } }],
      },
    };
    if (app === 'worker') change(files);
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(work, name), JSON.stringify(content));
    }
    execFileSync('tar', ['-cf', `${app}.tar`, ...Object.keys(files)], { cwd: work });
    const bytes = readFileSync(join(work, `${app}.tar`));
    writeFileSync(join(target, `${app}.tar`), bytes);
    sums[app] = createHash('sha256').update(bytes).digest('hex');
  }
  return sums;
}

test('M3: only the scanned files with the expected tag are loaded', () => {
  const check = (folder, sums) => checkImages(folder, { SHA, IMAGE_SUMS: JSON.stringify(sums) });
  inFolder((folder) => check(folder, saveImages(folder)));
  // Older Docker versions write no index.json.
  inFolder((folder) => {
    check(
      folder,
      saveImages(folder, (files) => delete files['index.json']),
    );
  });
  inFolder((folder) => {
    const sums = saveImages(folder);
    assert.throws(() => check(folder, { ...sums, worker: '0'.repeat(64) }), /not the one/);
    assert.throws(() => check(folder, { ...sums, worker: undefined }), /not the one/);
    assert.throws(() => checkImages(folder, { SHA }), /not the one/);
    writeFileSync(join(folder, 'api', 'worker.tar'), 'x');
    assert.throws(() => check(folder, sums), /exactly one file/);
  });
  const other = `nexus-api:${SHA}`;
  const changes = [
    (files) => (files['manifest.json'][0].RepoTags = [other]),
    (files) => files['manifest.json'][0].RepoTags.push(other),
    (files) => files['manifest.json'].push({ RepoTags: [other] }),
    (files) => files['index.json'].manifests.push({ annotations: {} }),
    (files) =>
      (files['index.json'].manifests[0].annotations['io.containerd.image.name'] = other),
  ];
  for (const change of changes) {
    inFolder((folder) => {
      const sums = saveImages(folder, change);
      assert.throws(() => check(folder, sums), /must hold one image|image list/);
    });
  }
});

const TEMPLATE = new URL('../../apps/web/public/staticwebapp.config.json', import.meta.url);
const web = {
  API_ORIGIN: 'https://api.example',
  SIGN_IN_ORIGIN: 'https://login.microsoftonline.com',
  ENTRA_TENANT_ID: '00000000-0000-4000-8000-0000000000e1',
  ENTRA_WEB_CLIENT_ID: '00000000-0000-4000-8000-0000000000e3',
  ENTRA_API_SCOPE: 'api://nexus-api/access_as_user',
};

test('M5: a web app that was built for other addresses is refused', () => {
  inFolder((folder) => {
    mkdirSync(join(folder, 'site', 'assets'), { recursive: true });
    const config = join(folder, 'site', 'staticwebapp.config.json');
    const template = join(folder, 'template.json');
    const code = join(folder, 'site', 'assets', 'index-1.js');
    writeFileSync(template, readFileSync(TEMPLATE, 'utf8'));
    writeFileSync(join(folder, 'build.json'), JSON.stringify(webInfo(web)));
    const good = fillConfig(readFileSync(template, 'utf8'), {
      apiOrigin: web.API_ORIGIN,
      signInOrigin: web.SIGN_IN_ORIGIN,
    });
    writeFileSync(config, good);
    writeFileSync(code, `const base="${web.API_ORIGIN}";`);
    // Info of the review: the page that may be framed is there, and it is empty.
    const redirectPage = join(folder, 'site', 'auth-redirect.html');
    assert.throws(() => checkWeb(folder, template, web), /has no auth-redirect\.html/);
    writeFileSync(redirectPage, '<!doctype html><html><body><SCRIPT src="/x.js"></SCRIPT></body></html>');
    assert.throws(() => checkWeb(folder, template, web), /auth-redirect\.html holds a script/);
    const page = new URL('../../apps/web/public/auth-redirect.html', import.meta.url);
    writeFileSync(redirectPage, readFileSync(page, 'utf8'));
    checkWeb(folder, template, web);

    const others = {
      API_ORIGIN: 'https://api-dev.example',
      ENTRA_TENANT_ID: web.ENTRA_WEB_CLIENT_ID,
      ENTRA_WEB_CLIENT_ID: web.ENTRA_TENANT_ID,
      ENTRA_API_SCOPE: 'api://other/access_as_user',
      SIGN_IN_ORIGIN: 'https://sign-in.example',
    };
    for (const [name, value] of Object.entries(others)) {
      assert.throws(() => checkWeb(folder, template, { ...web, [name]: value }), /another/, name);
      assert.throws(() => checkWeb(folder, template, { ...web, [name]: '' }), name);
    }
    writeFileSync(config, good.replace('api.example', 'api.example https://evil.example'));
    assert.throws(() => checkWeb(folder, template, web), /header file/);
    writeFileSync(config, good);
    writeFileSync(code, 'const base="https://evil.example";');
    assert.throws(() => checkWeb(folder, template, web), /does not hold the API address/);
  });
});

/**
 * Every `docker run` of a workflow with the lines of its command: while a line ends with a backslash, or, in a folded
 * `run: >-` (no backslashes), the following lines with the same indentation.
 */
function dockerRuns(text) {
  const lines = text.split(/\r?\n/);
  const blocks = [];
  lines.forEach((first, at) => {
    if (!first.includes('docker run')) return;
    const block = [first];
    const indent = first.search(/\S/);
    for (let i = at + 1; i < lines.length; i += 1) {
      const more = block.at(-1).endsWith('\\')
        ? true
        : !first.endsWith('\\') && lines[i].search(/\S/) === indent && !lines[i].trim().startsWith('- ');
      if (!more) break;
      block.push(lines[i]);
    }
    blocks.push(block.join('\n'));
  });
  return blocks;
}

test('M2: the reader of docker run blocks, and the three ways to name an image', () => {
  const text = [
    '      - run: |',
    '          docker run --rm \\',
    '            --env A \\',
    '            aquasec/x@sha256:' + 'a'.repeat(64),
    '          echo done',
    '      - run: >-',
    '          docker run --rm',
    '          busybox',
    '          sh',
    '      - uses: x',
  ].join('\n');
  const blocks = dockerRuns(text);
  assert.equal(blocks.length, 2);
  assert.ok(blocks[0].endsWith('a'.repeat(64)) && !blocks[0].includes('echo'));
  assert.ok(blocks[1].endsWith('sh') && !blocks[1].includes('uses'));
});

test('M2: every action is pinned, and so is every container', () => {
  const folder = new URL('../../.github/workflows/', import.meta.url);
  for (const file of readdirSync(folder)) {
    const text = readFileSync(new URL(file, folder), 'utf8');
    for (const [, uses] of text.matchAll(/uses: (\S+)/g)) {
      assert.match(uses, /^(\.\/.*\.yml|[\w./-]+@[0-9a-f]{40})$/, `${file}: ${uses}`);
    }
    // A `docker run` names its image in one of three ways: a line with a digest, the variable POSTGRES_IMAGE (which
    // must then hold a digest), or the image this job built itself a few steps earlier.
    const literal = /^\s+(mcr\.microsoft\.com|aquasec|zricethezav|rhysd)\/\S+@sha256:[0-9a-f]{64}(?: \\)?$/gm;
    const variable = /^\s+POSTGRES_IMAGE: postgres:[\w.-]+@sha256:[0-9a-f]{64}$/gm;
    const blocks = dockerRuns(text);
    assert.equal(blocks.length, text.split('docker run').length - 1, `${file}: a docker run that was not read`);
    const forms = blocks.map((block) => {
      const found = [
        (block.match(literal) ?? []).length,
        block.split('"$POSTGRES_IMAGE"').length - 1,
        block.split('"nexus-$APP:$GITHUB_SHA"').length - 1,
      ];
      assert.equal(found[0] + found[1] + found[2], 1, `${file}: a container without a digest:\n${block}`);
      return found.indexOf(1);
    });
    // No pinned line that no run uses, and every POSTGRES_IMAGE of the file is a pinned one.
    assert.equal((text.match(literal) ?? []).length, forms.filter((f) => f === 0).length, `${file}: digest lines`);
    const variables = text.match(/^\s*POSTGRES_IMAGE:.*$/gm) ?? [];
    assert.deepEqual(variables, text.match(variable) ?? [], `${file}: POSTGRES_IMAGE without a digest`);
    if (forms.includes(1)) assert.equal(variables.length, 1, `${file}: POSTGRES_IMAGE is set once`);
    // Service containers (`image:`) too.
    for (const [line] of text.matchAll(/^\s*image:.*$/gm)) {
      assert.match(line, /^\s+image: postgres:[\w.-]+@sha256:[0-9a-f]{64}$/, `${file}: ${line.trim()}`);
    }
    if (text.includes('id-token: write')) assert.ok(!text.includes('static-web-apps-deploy@'));
  }
});

test('L5: the DATOMS token rules find a written token and leave the code alone', () => {
  const read = readRepo;
  // Go syntax to JavaScript: (?i) becomes the flag, (?P<name> becomes (?<name>.
  const js = (go) => new RegExp(go.replace('(?i)', '').replaceAll('(?P<', '(?<'), 'i');
  const gitleaks = parseConfig(read('.gitleaks.toml')).rules.find((rule) => rule.id === 'nexus-datoms-token');
  const trivy = [...read('.github/trivy-secret.yaml').matchAll(/^ {4}regex: '(.+)'$/gm)];
  assert.equal(trivy.length, 2);
  const image = trivy.map(([, go]) => js(go.replaceAll("''", "'")));
  const rules = { repository: [js(gitleaks.regex)], image };
  // Made up here, so that no token-like text is written in this file.
  const value = 'Zx9'.repeat(8);
  const written = [
    `DATOMS_TOKEN=${value}`,
    `datomsToken: '${value}'`,
    `"datoms-token": "${value}"`,
    `datoms_api_key = "${value}"`,
    `DATOMS_PROD_SECRET=${value}`,
    `datoms.contract.key: "${value}:${value}"`,
  ];
  const harmless = [
    'DATOMS_TOKEN=',
    "token: env['DATOMS_TOKEN'] ?? '',",
    "if (!config.token) throw new Error('DATOMS_TOKEN is not set.');",
    "envFromVault('DATOMS_TOKEN', 'datoms-token')",
    'az keyvault secret set --name datoms-token --file /dev/stdin',
  ];
  for (const [where, list] of Object.entries(rules)) {
    for (const line of written) assert.ok(list.some((r) => r.test(line)), `${where}: ${line}`);
    for (const line of harmless) assert.ok(!list.some((r) => r.test(line)), `${where}: ${line}`);
  }
  // No severity filter on a secret scan, and none of the rule files is switched off.
  const deploy = read('.github/workflows/deploy-dev.yml');
  const step = /- name: Scan for secrets\n([^]*?)\n {6}- /.exec(deploy)[1];
  assert.ok(step.includes('--secret-config /trivy-secret.yaml') && !step.includes('--severity'));
  checkSecretScans([read('.github/workflows/ci.yml'), read('.github/workflows/weekly-scan.yml')]);
  checkDailyGate(read('.github/workflows/weekly-scan.yml'));
  checkGitleaksConfig(read('.gitleaks.toml'));
  checkLockfileConfig(read(LOCKFILE_CONFIG_FILE));
});

/*
 * P1-GITLEAKS-PIN: the secret scan is read as data, not as text.
 *
 * .gitleaks.toml is parsed (smol-toml) and must be GITLEAKS_CONFIG below, every rule, every setting and every
 * allow-list. ci.yml and weekly-scan.yml are parsed (yaml) and their jobs `secrets` must be the objects of
 * secretJobs(), with the top level of each file pinned too. So a comment, an indent or a quote that a reader
 * of the text would miss changes the data, and the data is compared whole. A scan is changed on purpose by
 * changing the file and its copy here in one pull request: the reviewer sees both.
 *
 * The text of .gitleaks.toml is also read line by line (checkConfigText), in case gitleaks's own TOML reader
 * reads a line in another way than smol-toml: no character codes, no `#` behind a setting or inside a list.
 *
 * P2-SEC-b (Q790): .gitleaks-lockfiles.toml, the config of the lockfile scans, is read the same two ways and must
 * be GITLEAKS_LOCKFILE_CONFIG, which is built from the rules of GITLEAKS_CONFIG: the two files hold the same rules.
 */

/** A file of the repository, as text. */
function readRepo(file) {
  return readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
}

/** A deep copy made of plain objects and arrays, so that deepStrictEqual compares data, not the parser's types. */
function plain(value) {
  if (Array.isArray(value)) return value.map(plain);
  if (value !== null && typeof value === 'object' && !(value instanceof Date)) {
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, plain(inner)]));
  }
  return value;
}

/** assert.deepStrictEqual, whose message starts with `label` and keeps the difference behind it. */
function same(actual, expected, label) {
  try {
    assert.deepStrictEqual(actual, expected);
  } catch (error) {
    throw new assert.AssertionError({ message: `${label}\n${error.message}`, actual, expected, operator: 'deepStrictEqual' });
  }
}

/**
 * P1-GITLEAKS-PIN third review M1: a carriage return, NEL, a line or paragraph separator or another control
 * character. yaml reads U+2028 or a lone CR inside a comment as part of the comment, while GitHub's reader and
 * libyaml end the line there, so a key behind it (`if: false`) would be seen by GitHub and not by this test. None
 * of them is in the files: .gitattributes keeps every file LF (`eol=lf`, pinned by checkAttributes), so a CRLF
 * file is refused too, on purpose. A tab is allowed. U+FFFD (what reading as UTF-8 makes of a byte that is not
 * UTF-8, such as a lone 0x85 that a Latin-1 reader would take as NEL) and U+FEFF (a byte order mark) are refused
 * as well (fourth review N1).
 */
// eslint-disable-next-line no-control-regex -- control characters are what this check looks for
const CONTROL = /[\r\u0085\u2028\u2029\ufeff\ufffd\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
function checkPlainCharacters(text, file) {
  assert.doesNotMatch(text, CONTROL, `${file}: a control character or line separator`);
}

function parseConfig(toml, file = '.gitleaks.toml') {
  checkPlainCharacters(toml, file);
  try {
    return plain(parseToml(toml));
  } catch (error) {
    assert.fail(`${file} does not parse: ${error.message.split('\n')[0]}`);
  }
}

/** YAML 1.2 as GitHub reads it: a key twice is an error, `<<` is a plain key, `on` is a text. */
function parseWorkflow(text, file) {
  checkPlainCharacters(text, file);
  let workflow;
  try {
    workflow = plain(parseYaml(text));
  } catch (error) {
    assert.fail(`${file} does not parse: ${error.message.split('\n')[0]}`);
  }
  assert.ok(workflow !== null && typeof workflow === 'object' && !Array.isArray(workflow), `${file}: not a mapping`);
  return workflow;
}

// The copy of .gitleaks.toml. Values are written as in the file (`[-]`, an empty group, `p{1}`), so that this
// file holds no long text that a rule would find; the JWT is put together from its three parts.
const BT = '`';
const JWT = ['^eyJhbGciOiJSUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', '(?:c2lnbmF0dXJl)+$'].join(String.raw`\.`);
const exact = (path) => `^${path.replaceAll('.', String.raw`\.`)}$`;
/** The login of the throw-away CI database, as the whole line `NAME: address` and nothing else on it. */
const CI_DATABASE_LINE = String.raw`^\s+[A-Z_]+: postgres://postgres:p{1}ostgres@localhost:5432/\w+\s*$`;
/** The two lockfiles: the product's and the model bench's (its checksums are allowed by line, P2-SEC). */
const LOCKFILES = ['pnpm-lock.yaml', 'tools/model-bench/pnpm-lock.yaml'];
/** A lockfile line that is a package checksum and nothing else (P2-SEC). */
const INTEGRITY_LINE = String.raw`^\s+resolution: \{integrity: sha512-[A-Za-z0-9+/]{86}==\}\s*$`;
/** The allow-list of the integrity lines of the two lockfiles, in both configs (P2-SEC, Q790). */
const INTEGRITY_LIST = {
  description: 'Package checksums of the two lockfiles (the product and the model bench): the whole integrity line',
  condition: 'AND',
  paths: LOCKFILES.map(exact),
  regexTarget: 'line',
  regexes: [INTEGRITY_LINE],
};
/** Every made-up password of the 13 database-address test files, now and in their history (P2-SEC). */
const DATABASE_TEST_PASSWORDS = ['hunter2', 'secret', 'made-up-value', 'pw2', 'plain-key', '5432'];
/** An allow-list by value: one rule, its exact files AND its exact made-up values. */
const valueList = (description, rule, paths, regexes) => ({
  description,
  targetRules: [rule],
  condition: 'AND',
  paths: paths.map(exact),
  regexes,
});
const GITLEAKS_CONFIG = {
  title: 'Nexus secret scan',
  // The rules of gitleaks itself, all of them: no disabledRules, no other file to extend.
  extend: { useDefault: true },
  allowlists: [
    valueList(
      "One made-up JWT (RS256, sub 1234567890, the word 'signature') in tests that check a token is never logged or stored",
      'jwt',
      [
        'apps/api/test/admin-integrations-db.test.ts',
        'apps/api/test/audit-db.test.ts',
        'apps/api/test/audit-sanitize.test.ts',
        'apps/api/test/audit-sanitize-review.test.ts',
        'packages/connectors/core/test/safe-error-codes.test.ts',
        'packages/datoms-client/test/safe-text-codes.test.ts',
      ],
      [JWT],
    ),
    valueList(
      'Public ids of two built-in Azure roles (Key Vault Secrets User, Key Vault Secrets Officer); not secrets',
      'generic-api-key',
      ['infra/modules/keyVault.bicep', 'infra/modules/keyVaultSecretReaders.bicep'],
      ['^4633458b-17de-408a-b874-0445c86b69e6$', '^b86a8fe4-44ce-4948-aee5-eccb2c155cd7$'],
    ),
    valueList('A placeholder ArcGIS key in one web test', 'generic-api-key', ['apps/web/test/map-config-qa.test.tsx'], [
      '^qa-placeholder-key-0123456789$',
    ]),
    valueList(
      'The made-up TICKET_SECRET of the API unit tests (P2-06)',
      'nexus-high-entropy-key',
      ['apps/api/test/helpers/auth.ts'],
      ['^test-only-ticket-secret[-]0123456789[-]abcdefghij$'],
    ),
    valueList(
      'Two made-up ticket secrets in one API config test (P2-06)',
      'nexus-high-entropy-key',
      ['apps/api/test/ticket-blob-config.test.ts'],
      ['^config-test-secret[-]0123456789[-]ABCDEFGHIJKLMN$', '^config-test-previous[-]0123456789[-]abcdefghijkl$'],
    ),
    valueList(
      'A made-up token in the address of a host that cannot exist (source.invalid); the test checks it is cleaned from the error text (P2-04)',
      'generic-api-key',
      ['apps/worker/test/p2-04-job-runner.test.ts'],
      ['^abc123456789$'],
    ),
    // P2-SEC-b: one commit of this branch wrote a made-up _authToken value in a test of this file; the file has
    // since built it at run time. That commit, this file and that value only.
    {
      description: 'A made-up _authToken value in one commit of infra/scripts/release-checks.test.mjs (P2-SEC-b), since built at run time',
      targetRules: ['generic-api-key'],
      condition: 'AND',
      commits: ['4cfb053781f397948524f90027eacfe93783c78b'],
      paths: [exact('infra/scripts/release-checks.test.mjs')],
      regexes: ['^abc123def456$'],
    },
    valueList(
      'A made-up Autodesk model id (base64 of urn:adsk.wipprod:fs.file:vf.abc?version=1) in one test of the model bench (P2-60); an id, not a key',
      'nexus-high-entropy-key',
      ['tools/model-bench/test/aps-hardening.test.ts'],
      ['^dXJuOmFkc2sud2lwcHJvZDpmcy5(?:)maWxlOnZmLmFiYz92ZXJzaW9uPTE$'],
    ),
  ],
  // Four rules of Nexus. Their ids start with `nexus-`: a rule with the id of a gitleaks rule would replace it.
  rules: [
    {
      id: 'nexus-datoms-token',
      description: 'A value is written next to the name of the DATOMS token',
      regex: String.raw`(?i)datoms[\w.-]{0,20}(?:token|key|secret)["'${BT}]?\s*[:=]\s*["'${BT}]?([A-Za-z0-9+/_=.~:-]{16,})`,
      secretGroup: 1,
      entropy: 3,
      keywords: ['datoms'],
      allowlists: [
        {
          description: 'The key check passes the token on by name (view.DATOMS_TOKEN); code, not a value',
          condition: 'AND',
          paths: [exact('scripts/keys/datoms.mjs')],
          regexes: [String.raw`^view\.DATOMS_TOKEN$`],
        },
      ],
    },
    {
      id: 'nexus-bearer-token',
      description: 'A token is written after the word Bearer',
      regex: String.raw`(?i)\bbearer\s+([A-Za-z0-9+/_=.~-]{20,})`,
      secretGroup: 1,
      entropy: 3.5,
      keywords: ['bearer'],
      allowlists: [
        {
          description: 'A made-up token in one API test',
          condition: 'AND',
          paths: [exact('apps/api/test/qa-di-03-create.test.ts')],
          regexes: [String.raw`^eyJhbGciOiJub25lIn0\.eyJzdWIiOiJ4In0\.$`],
        },
      ],
    },
    {
      id: 'nexus-high-entropy-key',
      description: 'A long random text that looks like a key',
      regex: String.raw`(?:^|[^A-Za-z0-9+/_-])([A-Za-z0-9+_-]{32,})={0,2}(?:$|[^A-Za-z0-9+/_-])`,
      secretGroup: 1,
      entropy: 4.5,
      allowlists: [
        INTEGRITY_LIST,
        {
          description: 'A made-up character set in one API test',
          condition: 'AND',
          paths: [exact('apps/api/test/qa-di-02-data-issue-db.test.ts')],
          regexes: ['^abcdefghijklmnopqrstuvwxyz(?:)0123456789$'],
        },
      ],
    },
    {
      id: 'nexus-database-url-password',
      description: 'A database address holds a password',
      regex: String.raw`(?i)\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqps?)://[^\s:@/"'${BT}]+:([^\s@/"'${BT}$<{]{3,})@`,
      secretGroup: 1,
      keywords: ['postgres', 'mysql', 'mongodb', 'redis', 'amqp'],
      allowlists: [
        {
          description: 'Made-up passwords in these test files, which check that a password is never logged',
          condition: 'AND',
          paths: [
            'apps/api/test/audit-db.test.ts',
            'apps/api/test/audit-sanitize.test.ts',
            'apps/api/test/config.test.ts',
            'apps/api/test/database-sign-in-log.test.ts',
            'apps/api/test/offline.test.ts',
            'apps/api/test/startup-error.test.ts',
            'apps/web/test/e2e-api-db-guard.test.ts',
            'apps/worker/test/database-sign-in-log.test.ts',
            'apps/worker/test/security-review.test.ts',
            'apps/worker/test/worker.test.ts',
            'db/test/entra-auth.test.ts',
            'db/test/urls.test.ts',
            'infra/scripts/release.test.mjs',
          ].map(exact),
          regexes: DATABASE_TEST_PASSWORDS.map((password) => `^${password}$`),
        },
        {
          description: 'A made-up test password in one commit of db/test/entra-url-cases.json, since replaced by <password>',
          commits: ['5d67cd8ba129cf19ff71218776a2b40907563eee'],
        },
        {
          description:
            'The throw-away PostgreSQL container of the CI job; it protects nothing. In ci.yml only: the same line in another file is a finding',
          condition: 'AND',
          paths: [exact('.github/workflows/ci.yml')],
          regexTarget: 'line',
          regexes: [CI_DATABASE_LINE],
        },
      ],
    },
  ],
};

/**
 * P2-SEC-b (Q790): the copy of .gitleaks-lockfiles.toml. No [extend], so no default config and no global allow-list
 * of gitleaks (which skips every lockfile). The four rules of GITLEAKS_CONFIG, each limited to the files named
 * pnpm-lock.yaml at any depth, with the one allow-list of the integrity lines and no other, then LOCKFILE_ONLY_RULES.
 */
const LOCKFILE_CONFIG_FILE = '.gitleaks-lockfiles.toml';
const LOCKFILE_PATH = String.raw`(?:^|/)pnpm-lock\.yaml$`;
/**
 * Review nit 2: four rules of the lockfile scan alone, for registry credentials in a resolved address or a copied
 * .npmrc line. Pinned here as they are; the four shared rules above stay built from GITLEAKS_CONFIG.
 */
const LOCKFILE_ONLY_RULES = [
  {
    id: 'nexus-lockfile-aws-access-key',
    description: 'An AWS access key id in a lockfile',
    regex: String.raw`\b(AKIA[0-9A-Z]{16})\b`,
    keywords: ['akia'],
  },
  {
    id: 'nexus-lockfile-aws-signature',
    description: 'A signed AWS address (X-Amz-Signature) in a lockfile',
    regex: 'X-Amz-Signature=([0-9a-f]{64})',
    keywords: ['x-amz-signature'],
  },
  {
    id: 'nexus-lockfile-npm-token',
    description: 'An npm access token in a lockfile',
    regex: String.raw`\b(npm_[A-Za-z0-9]{36})\b`,
    keywords: ['npm_'],
  },
  {
    id: 'nexus-lockfile-auth-token',
    description: 'An _authToken setting with a value in a lockfile',
    regex: String.raw`(?i)_authToken["']?[ \t]*[=:][ \t]*["']?([^\s"'}]{8,})`,
    keywords: ['_authtoken'],
  },
].map((rule) => ({ ...rule, path: LOCKFILE_PATH, secretGroup: 1 }));
const GITLEAKS_LOCKFILE_CONFIG = {
  title: 'Nexus lockfile secret scan',
  rules: [
    ...GITLEAKS_CONFIG.rules.map(({ allowlists, ...rule }) => ({
      ...rule,
      path: LOCKFILE_PATH,
      ...(allowlists?.includes(INTEGRITY_LIST) ? { allowlists: [INTEGRITY_LIST] } : {}),
    })),
    ...LOCKFILE_ONLY_RULES,
  ],
};

/**
 * The text of .gitleaks.toml, line by line, in the plain form that every TOML reader reads the same way:
 *  - no `\u`, `\U` or `\x` anywhere, so no name and no value is spelled with character codes;
 *  - a line is blank, a whole-line comment, a known header, or `name = value` with a bare name and a plain value
 *    (a text without escapes, a number, true or false, or a list of texts), with no `#` behind it;
 *  - a list over several lines holds one text per line, and no comment and no blank line (so no `# ]`).
 */
function checkConfigText(toml, file = '.gitleaks.toml') {
  checkPlainCharacters(toml, file);
  const where = (index) => `${file} text, line ${index + 1}`;
  assert.doesNotMatch(toml, /\\[uUx]/, `${file} text: a character written as a code`);
  const text = String.raw`(?:"[^"\\]*"|'''[^'\n]*''')`;
  const header = /^(?:\[extend\]|\[\[rules\]\]|\[\[allowlists\]\]| {2}\[\[rules\.allowlists\]\])$/;
  const setting = new RegExp(String.raw`^(?: {2})?[A-Za-z]+ = (?:${text}|'''.*'''|\[${text}(?:, ${text})*\]|\d+(?:\.\d+)?|true|false)$`);
  const opens = /^(?: {2})?[A-Za-z]+ = \[$/;
  const item = /^(?: {2}){1,2}'''[^'\n]*''',$/;
  const closes = /^(?: {2})?\]$/;
  let open = -1;
  toml.split('\n').forEach((line, index) => {
    if (open >= 0) {
      if (closes.test(line)) open = -1;
      else assert.match(line, item, `${where(index)}: inside a list, only one text per line, no comment and no blank line`);
    } else if (opens.test(line)) {
      open = index;
    } else if (line !== '' && !/^\s*#/.test(line)) {
      assert.ok(!line.includes('#'), `${where(index)}: a # on a setting line`);
      assert.ok(header.test(line) || setting.test(line), `${where(index)}: not a known header and not a plain setting`);
    }
  });
  assert.equal(open, -1, `${file} text: the list of line ${open + 1} is not closed`);
}

/** The whole parsed config is GITLEAKS_CONFIG: every rule, every setting, every allow-list, nothing more. */
function checkConfigData(config) {
  same(config, GITLEAKS_CONFIG, '.gitleaks.toml is not GITLEAKS_CONFIG in infra/scripts/release-checks.test.mjs');
}

function checkGitleaksConfig(toml) {
  checkConfigText(toml);
  checkConfigData(parseConfig(toml));
}

/** P2-SEC-b: .gitleaks-lockfiles.toml, as text and as data: GITLEAKS_LOCKFILE_CONFIG, nothing more. */
function checkLockfileConfig(toml) {
  checkConfigText(toml, LOCKFILE_CONFIG_FILE);
  same(
    parseConfig(toml, LOCKFILE_CONFIG_FILE),
    GITLEAKS_LOCKFILE_CONFIG,
    `${LOCKFILE_CONFIG_FILE} is not GITLEAKS_LOCKFILE_CONFIG in infra/scripts/release-checks.test.mjs`,
  );
}

/** Every `actions/checkout` step of a parsed workflow. */
const checkoutsOf = (workflow) =>
  Object.values(workflow?.jobs ?? {})
    .flatMap((job) => (Array.isArray(job?.steps) ? job.steps : []))
    .filter((step) => typeof step?.uses === 'string' && /^actions\/checkout@/i.test(step.uses));

const GITLEAKS_FLAGS = '--config /repo/.gitleaks.toml --verbose --redact --ignore-gitleaks-allow --no-banner --exit-code 1';
/** P2-SEC-b: the same flags with the config of the lockfile scans. */
const LOCKFILE_FLAGS = GITLEAKS_FLAGS.replace('/.gitleaks.toml ', `/${LOCKFILE_CONFIG_FILE} `);
const DOCKER = 'docker run --rm --network none --volume "$PWD:/repo:ro" --workdir /repo';
const SAFE_DIRECTORY = '--env GIT_CONFIG_COUNT=1 --env GIT_CONFIG_KEY_0=safe.directory --env GIT_CONFIG_VALUE_0=/repo';
// `--text`: git shows every file as text, also one that a .gitattributes marks `-diff` or `binary`.
const HISTORY_LOG = '--log-opts "--full-history --text HEAD"';
const EVERY_REF_LOG = '--log-opts "--full-history --text --all"';

/**
 * The two jobs `secrets`, as parsed: ci.yml reads the whole history of the commit under test, then the files of
 * its tree, then both again with the lockfile config (P2-SEC-b); weekly-scan.yml reads every branch and tag, with
 * each of the two configs (Q788). Each call prints file, line and rule and never the value
 * (--verbose --redact), is deaf to `gitleaks:allow` in a file (--ignore-gitleaks-allow) and fails on a finding.
 * Every step runs in bash (-eo pipefail). No `if`, no `continue-on-error`, no `env`, no `defaults`, no other
 * timeout. The two pins that Renovate moves (the checkout commit and the gitleaks image) are read from the files
 * and must be the same everywhere.
 */
/**
 * P2-SEC (Q792), P2-SEC-b (Q790): the canary, the last step of the job secrets of ci.yml. It plants made-up secrets,
 * built at run time (never written in the repository), in two folders of RUNNER_TEMP at the paths the narrowed
 * allow-lists name, and runs the same image with the same flags on them, three times:
 *  - .gitleaks.toml on the first folder must end with 1 and name the database password, the second Bearer token
 *    and the key next to the character set of qa-di-02, and must not name the lockfile (gitleaks' own default
 *    config skips every pnpm-lock.yaml; a finding there means gitleaks changed: Q792);
 *  - .gitleaks-lockfiles.toml on the same folder must end with 1, name the token of the lockfile, and name nothing
 *    outside pnpm-lock.yaml;
 *  - .gitleaks-lockfiles.toml on a folder with integrity lines only must end with 0 and name nothing: the integrity
 *    allow-list works in gitleaks itself, not only in the stand-in of this file.
 */
const CANARY_STEP = 'Secret scan canary (gitleaks)';
/** The docker call of the canary on one folder (`canary` or `sums`), read-only and without network. */
const canaryDocker = (folder) => `docker run --rm --network none --volume "$PWD:/repo:ro" --volume "$${folder}:/scan:ro" --workdir /scan \\`;
/** The checks of the canary; each is a line of its script that must be there (see checkCanary). */
const CANARY_CHECKS = [
  "if [ \"$status\" -ne 1 ]; then echo \"::error::the canary scan ended with $status, not 1 (leaks found)\"; failed=1; fi",
  "if ! found \"$log\" 'apps/api/test/config\\.test\\.ts' nexus-database-url-password; then",
  "if ! found \"$log\" 'apps/api/test/qa-di-03-create\\.test\\.ts' nexus-bearer-token; then",
  "if ! found \"$log\" 'apps/api/test/qa-di-02-data-issue-db\\.test\\.ts' nexus-high-entropy-key; then",
  "if grep -Eq 'Fingerprint:[[:space:]]+(\\./)?pnpm-lock\\.yaml:' \"$log\"; then",
  "if [ \"$lockstatus\" -ne 1 ]; then echo \"::error::the canary lockfile scan ended with $lockstatus, not 1 (leaks found)\"; failed=1; fi",
  "planted nexus-high-entropy-key '3|10|17|24|31' 'tokens in a tarball address'",
  "planted nexus-lockfile-npm-token '4|11|18|25|32' 'npm tokens'",
  "planted nexus-lockfile-aws-access-key '5|12|19|26|33' 'AWS access key ids'",
  "planted nexus-lockfile-aws-signature '6|13|20|27|34' 'AWS signatures'",
  "planted nexus-lockfile-auth-token '7|14|21|28|35' '_authToken settings'",
  "if [ \"$(count \"$locklog\" '[^:]+' '1|2|8|9|15|16|22|23|29|30')\" -ne 0 ]; then",
  "if grep -E 'Fingerprint:' \"$locklog\" | grep -Ev 'Fingerprint:[[:space:]]+(\\./)?pnpm-lock\\.yaml:' > /dev/null; then",
  "if [ \"$sumstatus\" -ne 0 ] || grep -q 'Fingerprint:' \"$sumlog\"; then",
];
const canaryScript = (image) =>
  [
    "canary=\"$RUNNER_TEMP/gitleaks-canary\"",
    "sums=\"$RUNNER_TEMP/gitleaks-canary-checksums\"",
    "log=\"$RUNNER_TEMP/gitleaks-canary.log\"",
    "locklog=\"$RUNNER_TEMP/gitleaks-canary-lockfiles.log\"",
    "sumlog=\"$RUNNER_TEMP/gitleaks-canary-checksums.log\"",
    "mkdir -p \"$canary/apps/api/test\" \"$sums\"",
    "made_up() { head -c 48 /dev/urandom | base64 -w 0 | tr -d '+/='; }",
    "checksum() { head -c 64 /dev/urandom | base64 -w 0 | tr '/' 'A'; }",
    "pick() { local x; x=$(head -c 2000 /dev/urandom | tr -dc \"$1\"); printf '%s' \"${x:0:$2}\"; }",
    "for n in 1 2 3 4 5; do",
    "  printf '  /canary-%s@1.0.0:\\n    resolution: {integrity: sha512-%s}\\n' \"$n\" \"$(checksum)\"",
    "  printf '    resolution: {tarball: https://registry.example/canary-%s.tgz?token=%s}\\n' \"$n\" \"$(made_up)\"",
    "  printf '    npmToken: npm_%s\\n    awsKey: AKIA%s\\n' \"$(pick 'A-Za-z0-9' 36)\" \"$(pick 'A-Z0-9' 16)\"",
    "  printf '    tarball: https://bucket.example/canary.tgz?X-Amz-Signature=%s\\n' \"$(pick '0-9a-f' 64)\"",
    "  printf '    //registry.example/:_authToken=%s\\n' \"$(made_up)\"",
    "done > \"$canary/pnpm-lock.yaml\"",
    "for n in 1 2 3 4 5; do",
    "  printf '  /canary-%s@1.0.0:\\n    resolution: {integrity: sha512-%s}\\n' \"$n\" \"$(checksum)\"",
    "done > \"$sums/pnpm-lock.yaml\"",
    "for n in 1 2 3 4 5; do",
    "  printf \"const url%s = 'postgres://canary:%s@db.example:5432/nexus';\\n\" \"$n\" \"$(made_up)\"",
    "done > \"$canary/apps/api/test/config.test.ts\"",
    "for n in 1 2 3 4 5; do",
    "  printf \"const header%s = 'Bearer %s';\\n\" \"$n\" \"$(made_up)\"",
    "done > \"$canary/apps/api/test/qa-di-03-create.test.ts\"",
    "for n in 1 2 3 4 5; do",
    "  printf \"const key%s = '%s';\\n\" \"$n\" \"$(made_up)\"",
    "done > \"$canary/apps/api/test/qa-di-02-data-issue-db.test.ts\"",
    "status=0",
    canaryDocker('canary'),
    `  ${image} \\`,
    `  dir ${GITLEAKS_FLAGS} . \\`,
    "  > \"$log\" 2>&1 || status=$?",
    "lockstatus=0",
    canaryDocker('canary'),
    `  ${image} \\`,
    `  dir ${LOCKFILE_FLAGS} . \\`,
    "  > \"$locklog\" 2>&1 || lockstatus=$?",
    "sumstatus=0",
    canaryDocker('sums'),
    `  ${image} \\`,
    `  dir ${LOCKFILE_FLAGS} . \\`,
    "  > \"$sumlog\" 2>&1 || sumstatus=$?",
    "for file in \"$log\" \"$locklog\" \"$sumlog\"; do echo \"== $file\"; cat \"$file\"; done",
    "found() { grep -Eq \"Fingerprint:[[:space:]]+(\\./)?$2:$3:[0-9]+\" \"$1\"; }",
    "failed=0",
    CANARY_CHECKS[0],
    CANARY_CHECKS[1],
    "  echo \"::error::the canary database password in apps/api/test/config.test.ts was not found\"; failed=1",
    "fi",
    CANARY_CHECKS[2],
    "  echo \"::error::the canary Bearer token in apps/api/test/qa-di-03-create.test.ts was not found\"; failed=1",
    "fi",
    CANARY_CHECKS[3],
    "  echo \"::error::the canary key in apps/api/test/qa-di-02-data-issue-db.test.ts was not found\"; failed=1",
    "fi",
    CANARY_CHECKS[4],
    "  echo \"::error::gitleaks now reads pnpm-lock.yaml with .gitleaks.toml: check both lockfile allow-lists (Q792)\"; failed=1",
    "fi",
    CANARY_CHECKS[5],
    "count() { { grep -E \"Fingerprint:[[:space:]]+(\\./)?pnpm-lock\\.yaml:$2:($3)([^0-9]|$)\" \"$1\" || true; } | sort -u | wc -l; }",
    "planted() {",
    "  if [ \"$(count \"$locklog\" \"$1\" \"$2\")\" -ne 5 ]; then",
    "    echo \"::error::the lockfile scan did not find all five canary $3 (rule $1, Q790)\"; failed=1",
    "  fi",
    "}",
    CANARY_CHECKS[6],
    CANARY_CHECKS[7],
    CANARY_CHECKS[8],
    CANARY_CHECKS[9],
    CANARY_CHECKS[10],
    CANARY_CHECKS[11],
    "  echo \"::error::the lockfile scan found a package or integrity line of the canary lockfile: check its allow-list (Q790)\"; failed=1",
    "fi",
    CANARY_CHECKS[12],
    "  echo \"::error::the lockfile scan found something outside pnpm-lock.yaml: check the path of its rules (Q790)\"; failed=1",
    "fi",
    CANARY_CHECKS[13],
    "  echo \"::error::the lockfile scan of the integrity lines ended with $sumstatus or found one: check its allow-list (Q790)\"; failed=1",
    "fi",
    "exit \"$failed\"",
    '',
  ].join('\n');

/**
 * The named checks of the canary (P2-SEC, Q792; P2-SEC-b, Q790), so that a refused change says why; the exact copy
 * catches the rest.
 */
function checkCanary(steps, image) {
  const canary = steps.at(-1);
  assert.equal(canary?.name, CANARY_STEP, 'ci.yml: the canary is not the last step of the job secrets');
  assert.equal(steps.filter((step) => step?.name === CANARY_STEP).length, 1, 'ci.yml: more than one canary');
  const run = typeof canary.run === 'string' ? canary.run : '';
  const lines = run.split('\n');
  const images = lines.filter((line) => line.includes('gitleaks:'));
  assert.ok(images.length === 3 && images.every((line) => line === `  ${image} \\`), 'ci.yml: the canary runs another gitleaks image');
  same(
    lines.filter((line) => line.startsWith('  dir ')),
    [`  dir ${GITLEAKS_FLAGS} . \\`, `  dir ${LOCKFILE_FLAGS} . \\`, `  dir ${LOCKFILE_FLAGS} . \\`],
    'ci.yml: the canary without the pinned flags',
  );
  same(
    lines.filter((line) => line.includes('docker')),
    [canaryDocker('canary'), canaryDocker('canary'), canaryDocker('sums')],
    'ci.yml: the canary does not scan its own folders, read-only and without network',
  );
  assert.ok(
    run.startsWith('canary="$RUNNER_TEMP/gitleaks-canary"\nsums="$RUNNER_TEMP/gitleaks-canary-checksums"\n'),
    'ci.yml: the canary folders are not in RUNNER_TEMP',
  );
  for (const line of CANARY_CHECKS) {
    assert.ok(lines.includes(line), `ci.yml: the canary does not fail the job without its findings (${line})`);
  }
  assert.ok(run.endsWith('\nexit "$failed"\n'), 'ci.yml: the canary does not fail the job without its findings (exit)');
}

function secretJobs(checkout, image) {
  const checkoutStep = { uses: checkout, with: { 'fetch-depth': 0, 'persist-credentials': false } };
  const scan = (name, ...words) => ({ name, shell: 'bash', run: words.join(' ') });
  return {
    ci: {
      'runs-on': 'ubuntu-latest',
      'timeout-minutes': 10,
      steps: [
        checkoutStep,
        scan('Secret scan of the whole history (gitleaks)', DOCKER, SAFE_DIRECTORY, image, `git ${GITLEAKS_FLAGS}`, `${HISTORY_LOG} /repo`),
        scan('Secret scan of the checked-out files (gitleaks)', DOCKER, image, `dir ${GITLEAKS_FLAGS} .`),
        scan('Lockfile secret scan of the whole history (gitleaks)', DOCKER, SAFE_DIRECTORY, image, `git ${LOCKFILE_FLAGS}`, `${HISTORY_LOG} /repo`),
        scan('Lockfile secret scan of the checked-out files (gitleaks)', DOCKER, image, `dir ${LOCKFILE_FLAGS} .`),
        { name: CANARY_STEP, shell: 'bash', run: canaryScript(image) },
      ],
    },
    weekly: {
      'runs-on': 'ubuntu-latest',
      'timeout-minutes': 10,
      permissions: { contents: 'read' },
      steps: [
        checkoutStep,
        scan('Secret scan of every branch and tag (gitleaks)', DOCKER, SAFE_DIRECTORY, image, `git ${GITLEAKS_FLAGS}`, `${EVERY_REF_LOG} /repo`),
        scan('Lockfile secret scan of every branch and tag (gitleaks)', DOCKER, SAFE_DIRECTORY, image, `git ${LOCKFILE_FLAGS}`, `${EVERY_REF_LOG} /repo`),
      ],
    },
  };
}

/**
 * The top level of each file, except its jobs. No workflow-level `env` (BASH_ENV, PATH, DOCKER_HOST reach every
 * step) and no `defaults` (a shell for every step). ci.yml runs on every pull request and every push to main;
 * the job `secrets` of ci.yml takes the permissions of the file.
 */
const WORKFLOW_TOP = {
  'ci.yml': {
    keys: ['concurrency', 'jobs', 'name', 'on', 'permissions'],
    pinned: {
      name: 'ci',
      on: { pull_request: null, push: { branches: ['main'] }, workflow_dispatch: null, schedule: [{ cron: '0 2 * * 0' }] },
      permissions: { contents: 'read' },
      // A pull request cancels its own older run; a push to main, a run by hand or by the schedule is never cancelled.
      concurrency: {
        group:
          "ci-${{ (github.event_name == 'workflow_dispatch' || github.event_name == 'schedule') && 'scale-' || '' }}${{ github.event_name == 'pull_request' && github.ref || github.sha }}",
        'cancel-in-progress': "${{ github.event_name == 'pull_request' }}",
      },
    },
  },
  'weekly-scan.yml': {
    keys: ['concurrency', 'jobs', 'name', 'on', 'permissions'],
    pinned: {
      name: 'weekly-scan',
      on: { schedule: [{ cron: '17 3 * * 1' }, { cron: '47 2 * * *' }], workflow_dispatch: null },
      permissions: {},
      concurrency: { group: 'weekly-scan', 'cancel-in-progress': false },
    },
  },
};
const GITLEAKS_IMAGE = /^zricethezav\/gitleaks:v(\d+)\.(\d+)\.(\d+)@sha256:[0-9a-f]{64}$/;
/** The oldest gitleaks the scan may run: Renovate may move the image up, a change may not move it down. */
const GITLEAKS_MINIMUM = [8, 30, 1];
/** True when version a (three numbers) is older than version b. */
const older = (a, b) => {
  const at = a.findIndex((part, index) => part !== b[index]);
  return at >= 0 && a[at] < b[at];
};
const REFUSED_FLAGS = /--gitleaks-ignore-path|--baseline-path|--max-target-megabytes|--since|--max-count|--no-git|--enable-rule|(^|\s)-[ib](\s|=|$)/;

/**
 * Fails unless ci.yml and weekly-scan.yml (texts) run the secret scan as pinned. The named checks come first, so
 * that a refused change says why; the exact comparison of the whole job comes last and catches the rest.
 */
function checkSecretScans([ciText, weeklyText]) {
  const files = { 'ci.yml': parseWorkflow(ciText, 'ci.yml'), 'weekly-scan.yml': parseWorkflow(weeklyText, 'weekly-scan.yml') };
  for (const [file, workflow] of Object.entries(files)) {
    for (const key of ['env', 'defaults']) assert.ok(!Object.hasOwn(workflow, key), `${file}: a workflow-level ${key}`);
    same(Object.keys(workflow).sort(), WORKFLOW_TOP[file].keys, `${file}: the top-level keys`);
    for (const [key, value] of Object.entries(WORKFLOW_TOP[file].pinned)) same(workflow[key], value, `${file}: the top-level ${key}`);
  }

  // One checkout commit in both files, and no checkout keeps the token in .git/config.
  const checkouts = Object.values(files).flatMap(checkoutsOf);
  const checkout = checkouts[0]?.uses ?? '';
  assert.match(checkout, /^actions\/checkout@[0-9a-f]{40}$/, 'the checkout is not pinned to a commit');
  for (const step of checkouts) {
    assert.equal(step.uses, checkout, 'a checkout with another SHA');
    assert.equal(step.with?.['persist-credentials'], false, `${step.uses}: persist-credentials is not false`);
  }
  // One gitleaks image, read from the history scan of ci.yml; the copy below needs it in all three calls.
  const historyRun = [files['ci.yml'].jobs?.secrets?.steps ?? []].flat().find((step) => step?.run?.includes?.(' git --config '))?.run;
  const image = / (\S+gitleaks\S*) git /.exec(historyRun ?? '')?.[1] ?? '';
  assert.match(image, GITLEAKS_IMAGE, 'ci.yml: no pinned gitleaks image in the history scan');
  const version = GITLEAKS_IMAGE.exec(image).slice(1, 4).map(Number);
  assert.ok(!older(version, GITLEAKS_MINIMUM), `ci.yml: the gitleaks image is older than v${GITLEAKS_MINIMUM.join('.')}`);

  const expected = secretJobs(checkout, image);
  for (const [file, name, logOpts] of [
    ['ci.yml', 'ci', HISTORY_LOG],
    ['weekly-scan.yml', 'weekly', EVERY_REF_LOG],
  ]) {
    const job = files[file].jobs?.secrets;
    assert.ok(job && typeof job === 'object', `${file}: no job secrets`);
    for (const key of ['if', 'continue-on-error', 'env', 'defaults', 'container', 'strategy', 'needs']) {
      assert.ok(!Object.hasOwn(job, key), `${file}: the job secrets has ${key}`);
    }
    assert.equal(job['timeout-minutes'], 10, `${file}: the timeout of the job secrets`);
    const steps = Array.isArray(job.steps) ? job.steps : [];
    for (const step of steps) {
      for (const key of ['if', 'continue-on-error', 'env', 'timeout-minutes', 'working-directory']) {
        assert.ok(!Object.hasOwn(step ?? {}, key), `${file}: a step of the job secrets has ${key}`);
      }
    }
    // The gitleaks calls; another step is refused by the exact comparison below.
    const runs = steps.map((step) => step?.run).filter((run) => typeof run === 'string' && run.includes('gitleaks:'));
    for (const run of runs) {
      assert.doesNotMatch(run, REFUSED_FLAGS, `${file}: a refused flag`);
      // Every call of the step (the canary makes three) has these flags, and the pinned flags of one of the configs.
      const calls = run.split('--config ').length - 1;
      const each = (flag) => run.split(flag).length - 1 >= Math.max(calls, 1);
      assert.ok(each('--ignore-gitleaks-allow'), `${file}: a scan without --ignore-gitleaks-allow`);
      assert.ok(each('--verbose --redact'), `${file}: a scan without --verbose --redact`);
      const pinned = run.split(GITLEAKS_FLAGS).length - 1 + run.split(LOCKFILE_FLAGS).length - 1;
      assert.ok(calls > 0 && pinned === calls, `${file}: a scan without the pinned flags`);
    }
    // One scan of the history with each config, in both files (P2-SEC-b, Q788: the lockfiles).
    const configs = [GITLEAKS_FLAGS, LOCKFILE_FLAGS];
    for (const flags of configs) {
      const history = runs.filter((run) => run.includes(` git ${flags} `));
      assert.equal(history.length, 1, `${file}: one scan of the history with ${flags.split(' ')[1]}`);
      assert.match(history[0], /--log-opts "[^"]*--text[^"]*"/, `${file}: the history scan without --text`);
      assert.ok(history[0].includes(logOpts), `${file}: the log options of the history scan`);
    }
    assert.equal(runs.filter((run) => run.includes(' git --config ')).length, configs.length, `${file}: one scan of the history per config`);
    if (file === 'ci.yml') {
      const lockfileFiles = runs.filter((run) => run.endsWith(` dir ${LOCKFILE_FLAGS} .`));
      assert.equal(lockfileFiles.length, 1, 'ci.yml: one lockfile scan of the checked-out files');
      checkCanary(steps, image);
    }
    same(job, expected[name], `${file}: the job secrets is not its copy in infra/scripts/release-checks.test.mjs`);
  }

  // Outside its job `secrets` a file runs no gitleaks and sets no log options.
  for (const [file, text, calls, logs] of [
    ['ci.yml', ciText, 7, 2],
    ['weekly-scan.yml', weeklyText, 2, 2],
  ]) {
    assert.equal(text.split('gitleaks:v').length - 1, calls, `${file}: gitleaks outside the job secrets`);
    assert.equal(text.split('--log-opts').length - 1, logs, `${file}: --log-opts outside the job secrets`);
  }
}

/**
 * weekly-scan.yml has two schedules. The daily one is for the job `secrets` alone: `audit` and `records` say so
 * themselves, and `images` runs only after `records`. Without these gates the audit and the image scan would
 * run every day, and after the first release the image job would sign in to Azure every day.
 */
function checkDailyGate(weeklyText) {
  const daily = '47 2 * * *';
  const weekly = parseWorkflow(weeklyText, 'weekly-scan.yml');
  same(weekly.on?.schedule?.map((entry) => entry?.cron), ['17 3 * * 1', daily], 'weekly-scan.yml: the schedules');
  // No job besides these four, so none runs daily without a gate here.
  same(Object.keys(weekly.jobs ?? {}), ['secrets', 'audit', 'records', 'images'], 'weekly-scan.yml: the jobs');
  const { audit, records, images } = weekly.jobs;
  assert.equal(audit?.if, `\${{ github.event.schedule != '${daily}' }}`, 'weekly-scan.yml: the gate of the job audit');
  assert.equal(
    records?.if,
    `\${{ github.ref == 'refs/heads/main' && github.event.schedule != '${daily}' }}`,
    'weekly-scan.yml: the gate of the job records',
  );
  assert.equal(images?.needs, 'records', 'weekly-scan.yml: the job images without records');
  assert.equal(images?.if, "${{ needs.records.outputs.found == 'true' }}", 'weekly-scan.yml: the gate of the job images');
}

test('L11: the weekly scan reads the released digests, always from the registry of dev', () => {
  const name = (registry, app, digit) =>
    `${registry}.azurecr.io/nexus-${app}@sha256:${String(digit).repeat(64)}`;
  const record = (registry, digits) =>
    JSON.stringify({
      sha: SHA,
      images: {
        api: name(registry, 'api', digits[0]),
        worker: name(registry, 'worker', digits[1]),
        migrate: name(registry, 'migrate', digits[2]),
      },
    });
  // Prod runs an older api than dev; the worker and the migrate image are the same.
  const found = releasedImages([record('crnexusdev', '123'), record('crnexusprod', '423')], 'crnexusdev');
  assert.deepEqual(found, [
    ['api', name('crnexusdev', 'api', 1)],
    ['worker', name('crnexusdev', 'worker', 2)],
    ['migrate', name('crnexusdev', 'migrate', 3)],
    ['api', name('crnexusdev', 'api', 4)],
  ]);
  const good = JSON.parse(record('crnexusdev', '123'));
  const refused = [
    set(good, 'images.api', 'docker.io/library/nexus-api:latest'),
    set(good, 'images.api', good.images.worker),
    set(good, 'images.worker', `${good.images.worker}; rm -rf /`),
    set(good, 'images.migrate', undefined),
    { sha: SHA },
  ];
  for (const bad of refused) {
    assert.throws(() => releasedImages([JSON.stringify(bad)], 'crnexusdev'), /no valid/);
  }
  assert.throws(() => releasedImages([], 'crnexusdev'), /no release record/);
  assert.throws(() => releasedImages([record('crnexusdev', '123')], undefined), /registry/);

  // Every scheduled or weekly check that the docs promise is really in a workflow.
  const read = readRepo;
  const weekly = read('.github/workflows/weekly-scan.yml');
  assert.match(weekly, /schedule:\n(\s+#.*\n)?\s+- cron: /);
  assert.ok(weekly.includes('release-checks.mjs released'));
  assert.ok(weekly.includes('--secret-config /trivy-secret.yaml'));
  for (const file of ['.github/workflows/ci.yml', '.github/workflows/weekly-scan.yml']) {
    assert.ok(read(file).includes('pnpm audit --audit-level high'), file);
  }
  const renovate = JSON.parse(read('renovate.json'));
  assert.ok(renovate.extends.includes('helpers:pinGitHubActionDigests'));
  assert.ok(renovate.extends.includes('docker:pinDigests'));
  assert.equal(renovate.automerge, false);
});

/** A stand-in for gitleaks: the Nexus rules of the parsed .gitleaks.toml with their own allow-lists, in JavaScript. */
function nexusSecretRules(config = parseConfig(readRepo('.gitleaks.toml'))) {
  const entropy = (s) => {
    const counts = new Map();
    for (const c of s) counts.set(c, (counts.get(c) ?? 0) + 1);
    return [...counts.values()].reduce((h, n) => h - (n / s.length) * Math.log2(n / s.length), 0);
  };
  const js = (go, flags = '') => new RegExp(go.replace('(?i)', ''), (go.startsWith('(?i)') ? 'i' : '') + flags);
  const rules = config.rules.map((rule) => ({
    id: rule.id,
    regex: js(rule.regex),
    every: js(rule.regex, 'g'),
    // As gitleaks: a rule with a path reads only the files whose path matches it (P2-SEC-b, the lockfile scan).
    files: rule.path === undefined ? null : js(rule.path),
    minEntropy: rule.entropy ?? 0,
    allow: (rule.allowlists ?? []).map((list) => ({
      paths: (list.paths ?? []).map((path) => js(path)),
      regexes: (list.regexes ?? []).map((regex) => js(regex)),
      target: list.regexTarget ?? 'secret',
      // As gitleaks: with AND a list allows only when its files AND its texts match; otherwise either is enough.
      both: list.condition === 'AND',
    })),
  }));
  /** The ids of the rules that report this line of this file, one per finding (every match of a rule counts). */
  const findings = (path, line) =>
    rules.flatMap(({ id, every, files, minEntropy, allow }) =>
      [...(files === null || files.test(path) ? line.matchAll(every) : [])]
        .filter((match) => entropy(match[1]) >= minEntropy)
        .filter((match) => {
          const texts = { secret: match[1], match: match[0], line };
          return !allow.some((a) => {
            const file = a.paths.some((p) => p.test(path));
            const value = a.regexes.some((r) => r.test(texts[a.target]));
            return a.both ? file && value : file || value;
          });
        })
        .map(() => id),
    );
  return { rules, findings };
}

/** Review M2: no `.gitleaksignore` in the repository, at any depth: gitleaks reads one by itself. */
function checkNoIgnoreFile(files) {
  same(
    files.filter((file) => /(^|\/)\.gitleaksignore$/i.test(file)),
    [],
    'a .gitleaksignore file',
  );
}

/**
 * P1-GITLEAKS-PIN: gitleaks reads the history with `git log -p`, and git shows a file marked `-diff` or `binary`
 * in a .gitattributes as "Binary files differ", so its lines would never be scanned. `--text` in the log options
 * (checkSecretScans) shows every file as text all the same; this is the second layer: the only .gitattributes is
 * the one at the root, as it is now, or there is none.
 */
function checkAttributes(files, read) {
  const found = files.filter((file) => /(^|\/)\.gitattributes$/i.test(file));
  if (found.length === 0) return;
  same(found, ['.gitattributes'], 'a .gitattributes besides the one at the root');
  const text = read('.gitattributes');
  assert.doesNotMatch(text, /(^|\s)[-!]?(?:diff|binary)\b/m, '.gitattributes: an attribute that changes how a diff is shown');
  same(text, '* text=auto eol=lf\n', '.gitattributes is not its copy in infra/scripts/release-checks.test.mjs');
}

/** One change of a text: `from` must be there `times` times, and every one becomes `to`. */
function change(text, from, to, times = 1) {
  assert.notEqual(from, to);
  assert.equal(text.split(from).length - 1, times, `not ${times} time(s) in the text: ${from}`);
  return text.replaceAll(from, () => to);
}

/**
 * Each case is [the reason it must be refused for, a function that makes the changed input]. The input is made
 * first, outside assert.throws (review M1): a `from` that is no longer in the file stops the test there and cannot
 * count as refused. The error must be an AssertionError whose message matches the reason.
 */
function refuses(check, cases) {
  for (const [name, [reason, make]] of Object.entries(cases)) {
    const input = make();
    assert.throws(
      () => check(input),
      (error) => {
        assert.ok(error instanceof assert.AssertionError, `${name}: not refused by a check: ${error}`);
        const first = error.message.split('\n')[0];
        assert.match(first, reason, `${name}: refused for another reason: ${first}`);
        return true;
      },
      name,
    );
  }
}

// The reasons of the config checks.
const TEXT = /^\.gitleaks\.toml text/;
const PARSE = /^\.gitleaks\.toml does not parse/;
const DATA = /^\.gitleaks\.toml is not GITLEAKS_CONFIG/;

test('review M1: a new, wider or longer allow-list by value fails until the copy in this file says the same', () => {
  const toml = readRepo('.gitleaks.toml');
  checkGitleaksConfig(toml);
  const edit = (from, to) => () => change(toml, from, to);
  refuses(checkGitleaksConfig, {
    // A list for every rule, every file and every value, at the end of the file and before the first rule.
    'a catch-all list at the end': [DATA, () => `${toml}\n[[allowlists]]\ndescription = "everything"\nregexes = ['''.''']\n`],
    'a catch-all list before the rules': [DATA, edit('[extend]\n', "[[allowlists]]\ndescription = \"all\"\npaths = ['''.*''']\n\n[extend]\n")],
    'an indented list': [TEXT, () => `${toml}\n  [[allowlists]]\n  paths = ['''.*''']\n`],
    'the old table for every rule': [TEXT, () => `${toml}\n[allowlist]\npaths = ['''.*''']\n`],
    // A value that matches more than the one made-up text.
    'a widened value': [DATA, edit("'''^qa-placeholder-key-0123456789$'''", "'''^qa-placeholder-key-.*$'''")],
    'a value without its end': [DATA, edit("'''^abc123456789$'''", "'''^abc123456789'''")],
    // One value more, or one file more, in a list that is there.
    'an extra value': [DATA, edit("regexes = ['''^abc123456789$''']", "regexes = ['''^abc123456789$''', '''^another-value$''']")],
    'an extra file': [
      DATA,
      edit(
        "paths = ['''^apps/web/test/map-config-qa\\.test\\.tsx$''']",
        "paths = ['''^apps/web/test/map-config-qa\\.test\\.tsx$''', '''^apps/web/src/config\\.ts$''']",
      ),
    ],
    'a file pattern': [DATA, edit("'''^infra/modules/keyVault\\.bicep$'''", "'''^infra/modules/.*\\.bicep$'''")],
    // The rule, the condition, or a setting that changes what the list compares.
    'another rule': [DATA, edit('targetRules = ["jwt"]', 'targetRules = ["jwt", "generic-api-key"]')],
    'no rule': [DATA, edit('targetRules = ["jwt"]\n', '')],
    'OR for AND': [DATA, edit('targetRules = ["jwt"]\ncondition = "AND"', 'targetRules = ["jwt"]\ncondition = "OR"')],
    'no condition': [DATA, edit('targetRules = ["jwt"]\ncondition = "AND"\n', 'targetRules = ["jwt"]\n')],
    'the whole line as the target': [DATA, edit('targetRules = ["jwt"]\n', 'targetRules = ["jwt"]\nregexTarget = "line"\n')],
    'a list removed': [DATA, () => toml.replace(/\[\[allowlists\]\]\n[^]*?\n\n/, '')],
  });
});

test('P1-GITLEAKS-PIN: the config, the three scans, the workflows around them and the daily gate are pinned as data', () => {
  const [toml, ci, weekly] = ['.gitleaks.toml', '.github/workflows/ci.yml', '.github/workflows/weekly-scan.yml'].map(readRepo);
  checkGitleaksConfig(toml);
  checkSecretScans([ci, weekly]);
  checkDailyGate(weekly);
  const edit = (from, to, times) => () => change(toml, from, to, times);
  const bearer = 'id = "nexus-bearer-token"\n';
  const bicepList = String.raw`  '''^infra/modules/keyVaultSecretReaders\.bicep$''',` + '\n]\n';
  const ciLine = "  regexes = ['''" + CI_DATABASE_LINE + "''']";

  // The bypasses of the second review, one by one.
  const bypasses = {
    '# ] in a list hides one more value': [TEXT, edit(bicepList, `${bicepList.slice(0, -2)}  # ]\n  '''^infra/.*$''',\n]\n`)],
    'a comment behind a setting': [TEXT, edit('keywords = ["bearer"]', 'keywords = ["bearer"] # and more')],
    'keywords that are never in a file': [DATA, edit('keywords = ["bearer"]', 'keywords = ["never-in-any-file"]')],
    'the entropy raised to 9': [DATA, edit('entropy = 3.5', 'entropy = 9.0')],
    'a regex that never matches': [DATA, edit("([A-Za-z0-9+/_=.~-]{20,})'''", "([A-Za-z0-9+/_=.~-]{20,})x{999}'''")],
    'another secretGroup': [DATA, edit('secretGroup = 1\nentropy = 3.0\n', 'secretGroup = 2\nentropy = 3.0\n')],
    'the CI database line not anchored': [DATA, edit(ciLine, "  regexes = ['''postgres://postgres:p{1}ostgres@localhost:5432/''']")],
  };
  refuses(checkGitleaksConfig, bypasses);
  // Third review M1: a line break that yaml or smol-toml may read in another way than gitleaks or GitHub.
  const CTRL = /: a control character or line separator$/;
  const breaks = { CR: '\r', NEL: '\u0085', 'U+2028': '\u2028', 'U+2029': '\u2029', VT: '\v', FF: '\f', NUL: '\0', US: '\x1f', DEL: '\x7f', 'U+FFFD': '\ufffd', BOM: '\ufeff' };
  refuses(
    checkGitleaksConfig,
    Object.fromEntries(
      Object.entries(breaks).map(([name, character]) => [`${name} in a comment`, [CTRL, edit('\ntitle = ', `${character}disabledRules = ["jwt"]\ntitle = `)]]),
    ),
  );
  refuses(parseConfig, { 'U+2028, read by itself': [CTRL, edit('\ntitle = ', '\u2028x = 1\ntitle = ')] });
  // The parsed layer refuses `# ]` on its own too (smol-toml reads the value behind it). A comment behind a setting
  // is dropped by smol-toml; only the text layer refuses it, in case gitleaks's TOML reader reads it otherwise.
  refuses((text) => checkConfigData(parseConfig(text)), { '# ] in a list, as data': [DATA, bypasses['# ] in a list hides one more value'][1]] });
  checkConfigData(parseConfig(bypasses['a comment behind a setting'][1]()));

  // The word allowlist in every form a reader of headers would not see.
  refuses(checkGitleaksConfig, {
    'an inline list for every rule': [TEXT, edit('[extend]\n', "allowlists = [{ regexes = ['''.'''] }]\n\n[extend]\n")],
    'a quoted header': [TEXT, () => `${toml}\n[["allowlists"]]\nregexes = ['''.''']\n`],
    'the old table': [TEXT, () => `${toml}\n[allowlist]\npaths = ['''.*''']\n`],
    'the old table, quoted and in capitals': [TEXT, () => `${toml}\n["Allowlist"]\npaths = ['''.*''']\n`],
    'a dotted key': [TEXT, () => `${toml}\nallowlist.paths = ['''.*''']\n`],
    'an inline list in a rule': [TEXT, edit(bearer, `${bearer}allowlists = [{ regexes = ['''.'''] }]\n`)],
    'one more list of a Nexus rule': [DATA, () => `${toml}\n  [[rules.allowlists]]\n  regexes = ['''.''']\n`],
    'a header with a comment behind it': [TEXT, () => `${toml}\n[[allowlists]] # all\nregexes = ['''.''']\n`],
  });
  // [extend]: a rule of gitleaks switched off, all of them switched off, or another base.
  refuses(checkGitleaksConfig, {
    'a rule switched off': [DATA, edit('useDefault = true\n', 'useDefault = true\ndisabledRules = ["jwt"]\n')],
    'a rule switched off, as a dotted key': [TEXT, () => `${toml}\nextend.disabledRules = ["generic-api-key"]\n`],
    'the rules of gitleaks off': [DATA, edit('useDefault = true\n', 'useDefault = false\n')],
    'no [extend]': [DATA, edit('[extend]\nuseDefault = true\n', '')],
    'another file as the base': [DATA, edit('useDefault = true\n', 'useDefault = true\npath = "other.toml"\n')],
    'a second table': [PARSE, () => `${toml}\n[extend]\ndisabledRules = ["jwt"]\n`],
  });
  // Character codes, the rules themselves, and a rule that replaces one of gitleaks.
  refuses(checkGitleaksConfig, {
    'a header spelled with a code': [TEXT, () => `${toml}\n[["\\u0061llowlists"]]\nregexes = ['''.''']\n`],
    'a setting spelled with a code': [TEXT, edit(bearer, `${bearer}"p\\u0061th" = '''^apps/'''\n`)],
    'a long code': [TEXT, () => `${toml}\n"\\U00000061llowlist" = { paths = ['''.*'''] }\n`],
    'a code in a value': [TEXT, edit("'''^abc123456789$'''", "'''^\\x61bc123456789$'''")],
    'a fifth rule': [DATA, () => `${toml}\n[[rules]]\nid = "nexus-other"\nregex = '''x'''\n`],
    'a rule with the id of a gitleaks rule': [DATA, () => `${toml}\n[[rules]]\nid = "generic-api-key"\nregex = '''never-matches'''\n`],
    'a Nexus rule renamed to a gitleaks rule': [DATA, edit('id = "nexus-high-entropy-key"', 'id = "jwt"')],
    'a rule header with blanks': [TEXT, () => `${toml}\n[[ rules ]]\nid = "jwt"\nregex = '''never-matches'''\n`],
    'a quoted rule header': [TEXT, () => `${toml}\n[["rules"]]\nid = "jwt"\nregex = '''never-matches'''\n`],
    'a rule header with a comment behind it': [TEXT, () => `${toml}\n[[rules]] # more\nid = "jwt"\nregex = '''never-matches'''\n`],
    'rules as an inline list': [TEXT, edit('[extend]\n', "rules = [{ id = \"jwt\", regex = '''never-matches''' }]\n\n[extend]\n")],
    'two rules made one': [PARSE, edit(`[[rules]]\n${bearer}`, bearer)],
    'a second id in a rule': [PARSE, edit(bearer, `${bearer}  id = "jwt"\n`)],
    'a table that is not known': [TEXT, () => `${toml}\n[other]\nx = 1\n`],
    'a regex over two lines': [TEXT, edit("regex = '''(?i)\\bbearer", "regex = '''\nid = \"x\"\n(?i)\\bbearer")],
  });
  // Review L1: one setting more in a Nexus rule or in one of its lists, in any spelling.
  refuses(checkGitleaksConfig, {
    'a rule that reads only some files': [DATA, edit(bearer, `${bearer}path = '''^docs/'''\n`)],
    'a rule with keywords it had not': [DATA, edit('id = "nexus-high-entropy-key"\n', 'id = "nexus-high-entropy-key"\nkeywords = ["never-there"]\n')],
    'a rule with an entropy it had not': [
      DATA,
      edit('id = "nexus-database-url-password"\n', 'id = "nexus-database-url-password"\nentropy = 7.9\n'),
    ],
    'a quoted setting': [TEXT, edit(bearer, `${bearer}"path" = '''^docs/'''\n`)],
    'a dotted setting': [TEXT, edit(bearer, `${bearer}allow.path = '''^docs/'''\n`)],
    'a setting of a rule lost': [DATA, edit('secretGroup = 1\nentropy = 3.5\n', 'entropy = 3.5\n')],
    'a list of a rule with any text': [
      DATA,
      edit("  regexes = ['''^eyJhbGciOiJub25lIn0\\.eyJzdWIiOiJ4In0\\.$''']\n", "  regexes = ['''.''']\n"),
    ],
    'a list of a rule without its texts': [DATA, edit("  regexes = ['''^eyJhbGciOiJub25lIn0\\.eyJzdWIiOiJ4In0\\.$''']\n", '')],
    // P2-SEC: the lockfiles by their integrity line only, the database tests by their passwords only.
    'the lockfiles whole again': [DATA, edit('  regexTarget = "line"\n  regexes = [\'\'\'^\\s+resolution:', '  regexes = [\'\'\'^\\s+resolution:')],
    'any integrity line': [DATA, edit('sha512-[A-Za-z0-9+/]{86}==', 'sha512-.*')],
    'a database password more': [DATA, edit("    '''^5432$''',\n", "    '''^5432$''',\n    '''^.*$''',\n")],
    'a title that is a table': [DATA, edit('title = "Nexus secret scan"\n', 'title = "Nexus secret scan"\nallow = 1\n')],
  });
  // Review L2: the login of the CI database is allowed as a whole line of ci.yml, and of no other file.
  const ciOnly = String.raw`  paths = ['''^\.github/workflows/ci\.yml$''']` + '\n';
  refuses(checkGitleaksConfig, {
    'the line in every file again': [DATA, edit(`  condition = "AND"\n${ciOnly}`, '')],
    'the line or the file': [DATA, edit(`  condition = "AND"\n${ciOnly}`, `  condition = "OR"\n${ciOnly}`)],
    'no condition (either is enough)': [DATA, edit(`  condition = "AND"\n${ciOnly}`, ciOnly)],
    'every workflow': [DATA, edit(ciOnly, String.raw`  paths = ['''^\.github/workflows/.*$''']` + '\n')],
    'one more file': [DATA, edit(ciOnly, String.raw`  paths = ['''^\.github/workflows/ci\.yml$''', '''^apps/api/src/config/env\.ts$''']` + '\n')],
    'any password': [DATA, edit(':p{1}ostgres@localhost:5432/', ':.*@localhost:5432/')],
    'a list behind it': [DATA, () => `${toml}\n  [[rules.allowlists]]\n  description = "more"\n  paths = ['''^docs/x$''']\n`],
  });

  // P2-SEC-b (Q790): .gitleaks-lockfiles.toml, the config of the lockfile scans, read the same two ways.
  const lockToml = readRepo(LOCKFILE_CONFIG_FILE);
  checkLockfileConfig(lockToml);
  const LOCK_TEXT = /^\.gitleaks-lockfiles\.toml text/;
  const LOCK_DATA = /^\.gitleaks-lockfiles\.toml is not GITLEAKS_LOCKFILE_CONFIG/;
  const lockEdit = (from, to, times) => () => change(lockToml, from, to, times);
  const lockTitle = 'title = "Nexus lockfile secret scan"\n';
  const lockPath = "path = '''(?:^|/)pnpm-lock\\.yaml$'''\n";
  const bearerRegex = "regex = '''(?i)\\bbearer\\s+([A-Za-z0-9+/_=.~-]{20,})'''\n";
  refuses(checkLockfileConfig, {
    "gitleaks' default config, which skips every lockfile": [LOCK_DATA, lockEdit(lockTitle, `${lockTitle}\n[extend]\nuseDefault = true\n`)],
    'a rule on every file': [LOCK_DATA, lockEdit(`${bearerRegex}${lockPath}`, bearerRegex)],
    'the root lockfile only': [LOCK_DATA, lockEdit(lockPath, "path = '''^pnpm-lock\\.yaml$'''\n", 8)],
    // Review nit 2: the lockfile-only rules are pinned too.
    'a lockfile-only rule less': [
      LOCK_DATA,
      lockEdit(lockToml.slice(lockToml.indexOf('[[rules]]\nid = "nexus-lockfile-npm-token"'), lockToml.indexOf('[[rules]]\nid = "nexus-lockfile-auth-token"')), ''),
    ],
    'the npm rule on every file': [LOCK_DATA, lockEdit("regex = '''\\b(npm_[A-Za-z0-9]{36})\\b'''\n" + lockPath, "regex = '''\\b(npm_[A-Za-z0-9]{36})\\b'''\n")],
    'the AWS key rule never matches': [LOCK_DATA, lockEdit('AKIA[0-9A-Z]{16}', 'AKIA[0-9A-Z]{99}')],
    'the signature rule with an entropy': [LOCK_DATA, lockEdit('id = "nexus-lockfile-aws-signature"\n', 'id = "nexus-lockfile-aws-signature"\nentropy = 9.0\n')],
    'the auth token rule with keywords never in a file': [LOCK_DATA, lockEdit('keywords = ["_authtoken"]', 'keywords = ["never-there"]')],
    'the auth token rule across lines': [LOCK_DATA, lockEdit('_authToken["\']?[ \\t]*[=:][ \\t]*', '_authToken["\']?\\s*[=:]\\s*')],
    'the auth token rule on any length': [LOCK_DATA, lockEdit('([^\\s"\'}]{8,})', '([^\\s"\'}]+)')],
    'a global allow-list': [LOCK_DATA, () => `${lockToml}\n[[allowlists]]\npaths = ['''^pnpm-lock\\.yaml$''']\n`],
    'a rule switched off': [LOCK_DATA, lockEdit(lockTitle, `${lockTitle}\n[extend]\ndisabledRules = ["nexus-high-entropy-key"]\n`)],
    'the lockfiles whole again': [LOCK_DATA, lockEdit('  regexTarget = "line"\n', '')],
    'any integrity line': [LOCK_DATA, lockEdit('sha512-[A-Za-z0-9+/]{86}==', 'sha512-.*')],
    'a rule with another entropy than .gitleaks.toml': [LOCK_DATA, lockEdit('entropy = 4.5', 'entropy = 9.0')],
    'a rule less': [LOCK_DATA, lockEdit(lockToml.slice(lockToml.indexOf('[[rules]]\nid = "nexus-datoms-token"'), lockToml.indexOf('[[rules]]\nid = "nexus-bearer-token"')), '')],
    'a list of a rule with any text': [LOCK_DATA, () => `${lockToml}\n  [[rules.allowlists]]\n  regexes = ['''.''']\n`],
    'a comment behind a setting': [LOCK_TEXT, lockEdit('keywords = ["bearer"]', 'keywords = ["bearer"] # and more')],
    'a setting spelled with a code': [LOCK_TEXT, lockEdit(bearerRegex, `${bearerRegex}"p\\u0061th" = '''^docs/'''\n`)],
    'a control character': [/^\.gitleaks-lockfiles\.toml: a control character or line separator$/, lockEdit(lockTitle, `\u2028${lockTitle}`)],
    'does not parse': [/^\.gitleaks-lockfiles\.toml does not parse/, () => `${lockToml}\n[[rules]]\nid = "x"\nid = "y"\n`],
  });

  // The workflows. Each case changes one thing of the real file.
  const scans = ([a, b]) => checkSecretScans([a, b]);
  const inCi = (from, to, times) => () => [change(ci, from, to, times), weekly];
  const inWeekly = (from, to, times) => () => [ci, change(weekly, from, to, times)];
  /** One change at the first or the last place of a text that a file has more than once (P2-SEC-b, Q788). */
  const atIn = (text, file, from, to, last) => {
    const at = last ? text.lastIndexOf(from) : text.indexOf(from);
    assert.ok(at >= 0 && text.indexOf(from) !== text.lastIndexOf(from), `not more than once in ${file}: ${from}`);
    return text.slice(0, at) + to + text.slice(at + from.length);
  };
  const atInCi = (from, to, last = false) => () => [atIn(ci, 'ci.yml', from, to, last), weekly];
  const atInWeekly = (from, to, last = false) => () => [ci, atIn(weekly, 'weekly-scan.yml', from, to, last)];
  const image = / (\S+gitleaks\S*) git /.exec(parseYaml(ci).jobs.secrets.steps[1].run)[1];
  const checkout = checkoutsOf(parseYaml(ci))[0].uses;
  const ciJob = `  secrets:\n    runs-on: ubuntu-latest\n    timeout-minutes: 10\n    steps:\n      - uses: ${checkout}`;
  const weeklyJob = `  secrets:\n    runs-on: ubuntu-latest\n    timeout-minutes: 10\n    permissions:\n`;
  // The end of the files scan with .gitleaks.toml; the lockfile scan of the files ends the same with its own config.
  const filesHead = '/.gitleaks.toml --verbose --redact --ignore-gitleaks-allow --no-banner';
  const filesEnd = `${filesHead} --exit-code 1 .\n`;
  const canaryEnd = '          exit "$failed"\n';
  const filesStep = '      - name: Secret scan of the checked-out files (gitleaks)\n';
  const historyStep = '      - name: Secret scan of the whole history (gitleaks)\n';
  const weeklyStep = '      - name: Secret scan of every branch and tag (gitleaks)\n';
  const everyRef = `${EVERY_REF_LOG} /repo\n`;
  const jobsKey = '\njobs:\n';
  refuses(scans, {
    // The bypasses of the second review.
    'a comment line, then if: false, in ci.yml': [/ci\.yml: the job secrets has if/, inCi(canaryEnd, `${canaryEnd}  # the next job\n    if: false\n`)],
    'a comment line, then if: false, in weekly-scan.yml': [
      /weekly-scan\.yml: the job secrets has if/,
      atInWeekly(everyRef, `${everyRef}  # the next job\n    if: false\n`, true),
    ],
    'BASH_ENV for the whole file': [/ci\.yml: a workflow-level env/, inCi(jobsKey, `\nenv:\n  BASH_ENV: ./run-first.sh\n${jobsKey}`)],
    'PATH for the whole file': [/weekly-scan\.yml: a workflow-level env/, inWeekly(jobsKey, `\nenv:\n  PATH: /tmp/bin\n${jobsKey}`)],
    'DOCKER_HOST for the whole file': [/ci\.yml: a workflow-level env/, inCi(jobsKey, `\nenv:\n  DOCKER_HOST: tcp://elsewhere:2375\n${jobsKey}`)],
    'a quoted "defaults"': [/ci\.yml: a workflow-level defaults/, inCi(jobsKey, `\n"defaults":\n  run:\n    shell: sh\n${jobsKey}`)],
    'a job that may fail': [/ci\.yml: the job secrets has continue-on-error/, inCi(ciJob, ciJob.replace('    steps:', '    continue-on-error: true\n    steps:'))],
    'a step that may fail': [/ci\.yml: a step of the job secrets has continue-on-error/, inCi(filesStep, `${filesStep}        continue-on-error: true\n`)],
    'timeout-minutes: 0 on the job': [/weekly-scan\.yml: the timeout of the job secrets/, inWeekly(weeklyJob, weeklyJob.replace(': 10', ': 0'))],
    'timeout-minutes: 0 on a step': [/ci\.yml: a step of the job secrets has timeout-minutes/, inCi(historyStep, `${historyStep}        timeout-minutes: 0\n`)],
    'no --text in ci.yml': [/ci\.yml: the history scan without --text/, atInCi('--full-history --text HEAD', '--full-history HEAD')],
    'no --text in the lockfile scan of the history': [/ci\.yml: the history scan without --text/, atInCi('--full-history --text HEAD', '--full-history HEAD', true)],
    'no --text in weekly-scan.yml': [/weekly-scan\.yml: the history scan without --text/, atInWeekly('--full-history --text --all', '--full-history --all')],
    'no --text in the weekly lockfile scan': [/weekly-scan\.yml: the history scan without --text/, atInWeekly('--full-history --text --all', '--full-history --all', true)],
    'another checkout commit': [/a checkout with another SHA/, inCi(ciJob, ciJob.replace(checkout, `actions/checkout@${'d'.repeat(40)}`))],
    'the token kept by the checkout': [/persist-credentials is not false/, inWeekly('          persist-credentials: false\n      - name: Secret scan', '          persist-credentials: true\n      - name: Secret scan')],
  });
  // Third review M1: each character behind the comment line above a job, then `if: false`. GitHub would read the
  // `if:` as a key of the job before it (secrets in ci.yml, records in weekly-scan.yml); yaml reads a comment.
  const hidden = (text, character) => change(text, '\n  audit:\n', `${character}    if: false\n  audit:\n`);
  refuses(
    scans,
    Object.fromEntries(
      Object.entries(breaks).flatMap(([name, character]) => [
        [`${name} in a comment of ci.yml`, [/^ci\.yml: a control character or line separator$/, () => [hidden(ci, character), weekly]]],
        [`${name} in a comment of weekly-scan.yml`, [/^weekly-scan\.yml: a control character or line separator$/, () => [ci, hidden(weekly, character)]]],
      ]),
    ),
  );
  // Without that check the CR case would pass: yaml reads the same data as from the real file.
  same(plain(parseYaml(hidden(ci, '\r'))), plain(parseYaml(ci)), 'yaml reads a lone CR in a comment as a comment');
  // A CRLF file is refused too (the repository is LF, .gitattributes `eol=lf`).
  refuses(scans, { 'ci.yml with CRLF': [/^ci\.yml: a control character or line separator$/, () => [ci.replaceAll('\n', '\r\n'), weekly]] });
  // N1: the image may move up, never below v8.30.1. N2: the concurrency of ci.yml is pinned.
  const version = (to) => () => [change(ci, image, image.replace(/:v[\d.]+@/, `:${to}@`), 7), change(weekly, image, image.replace(/:v[\d.]+@/, `:${to}@`), 2)];
  for (const newer of ['v8.30.2', 'v8.31.0', 'v9.0.0']) checkSecretScans(version(newer)());
  refuses(scans, {
    'an older gitleaks': [/^ci\.yml: the gitleaks image is older than v8\.30\.1$/, version('v8.30.0')],
    'a much older gitleaks': [/^ci\.yml: the gitleaks image is older than v8\.30\.1$/, version('v7.99.99')],
    'a push to main cancelled by the next': [
      /^ci\.yml: the top-level concurrency$/,
      inCi("  cancel-in-progress: ${{ github.event_name == 'pull_request' }}\n", '  cancel-in-progress: true\n'),
    ],
  });
  refuses(scans, {
    // Earlier reviews: the flags of the three calls.
    'ci.yml, the history, hears gitleaks:allow': [/ci\.yml: a scan without --ignore-gitleaks-allow/, inCi('git --config /repo/.gitleaks.toml --verbose --redact --ignore-gitleaks-allow', 'git --config /repo/.gitleaks.toml --verbose --redact')],
    'ci.yml, the files, hear gitleaks:allow': [/ci\.yml: a scan without --ignore-gitleaks-allow/, inCi('\n          dir --config /repo/.gitleaks.toml --verbose --redact --ignore-gitleaks-allow', '\n          dir --config /repo/.gitleaks.toml --verbose --redact')],
    'the canary hears gitleaks:allow': [/ci\.yml: a scan without --ignore-gitleaks-allow/, inCi('\n            dir --config /repo/.gitleaks.toml --verbose --redact --ignore-gitleaks-allow', '\n            dir --config /repo/.gitleaks.toml --verbose --redact')],
    'weekly-scan.yml hears gitleaks:allow': [/weekly-scan\.yml: a scan without --ignore-gitleaks-allow/, atInWeekly(' --ignore-gitleaks-allow', '')],
    'the weekly lockfile scan hears gitleaks:allow': [/weekly-scan\.yml: a scan without --ignore-gitleaks-allow/, atInWeekly(' --ignore-gitleaks-allow', '', true)],
    // In a folded block `#` is text, so bash would read the rest of the command as a comment.
    'the flag only in a comment': [/ci\.yml: the job secrets is not its copy/, inCi(filesEnd, filesHead + ' --exit-code 1 . # --ignore-gitleaks-allow\n')],
    'the value in the log': [/ci\.yml: a scan without --verbose --redact/, inCi('--verbose --redact ', '--verbose ', 7)],
    'the value in the log of the lockfile scan': [/ci\.yml: a scan without --verbose --redact/, atInCi('lockfiles.toml --verbose --redact ', 'lockfiles.toml --verbose ')],
    'every branch becomes one': [/weekly-scan\.yml: the log options of the history scan/, atInWeekly('--full-history --text --all', '--full-history --text HEAD')],
    'every branch becomes one for the lockfiles': [/weekly-scan\.yml: the log options of the history scan/, atInWeekly('--full-history --text --all', '--full-history --text HEAD', true)],
    'a finding that does not fail': [/ci\.yml: a scan without the pinned flags/, inCi(filesEnd, filesHead + ' --exit-code 0 .\n')],
    'a third call outside the job': [
      /weekly-scan\.yml: gitleaks outside the job secrets/,
      () => [ci, `${weekly}\n  other:\n    steps:\n      - run: docker run x/gitleaks:v8 git --log-opts HEAD\n`],
    ],
    'the scan of every branch on one schedule only': [
      /weekly-scan\.yml: the job secrets has if/,
      inWeekly(weeklyJob, weeklyJob.replace('    runs-on:', "    if: ${{ github.event.schedule == '47 2 * * *' }}\n    runs-on:")),
    ],
    // Review M3: the steps and their jobs are exact copies.
    'a global flag that hides the findings': [/ci\.yml: the job secrets is not its copy/, atInCi(`${image}\n          dir `, `${image}\n          dir --log-level fatal `)],
    'a global flag that hides the lockfile findings': [/ci\.yml: one lockfile scan of the checked-out files/, atInCi(`${image}\n          dir `, `${image}\n          dir --log-level fatal `, true)],
    'one more folder in the container': [
      /ci\.yml: the job secrets is not its copy/,
      atInCi('--workdir /repo\n          zricethezav', '--workdir /repo --volume "$HOME:/home:ro"\n          zricethezav'),
    ],
    'a pipe behind the call': [/ci\.yml: the job secrets is not its copy/, inCi(filesEnd, filesHead + ' --exit-code 1 . | cat\n')],
    'a pipe behind the weekly call': [/weekly-scan\.yml: the job secrets is not its copy/, atInWeekly(everyRef, `${EVERY_REF_LOG} /repo | cat\n`)],
    'a pipe behind the weekly lockfile call': [/weekly-scan\.yml: the job secrets is not its copy/, atInWeekly(everyRef, `${EVERY_REF_LOG} /repo | cat\n`, true)],
    'a step that is skipped': [/ci\.yml: a step of the job secrets has if/, inCi(historyStep, `${historyStep}        if: ${'$'}{{ github.event_name == 'push' }}\n`)],
    'the weekly step is skipped': [/weekly-scan\.yml: a step of the job secrets has if/, inWeekly(weeklyStep, `${weeklyStep}        if: false\n`)],
    'the job of ci.yml is skipped': [/ci\.yml: the job secrets has if/, inCi(ciJob, ciJob.replace('    runs-on:', "    if: github.event_name == 'push'\n    runs-on:"))],
    'a step without pipefail': [/ci\.yml: the job secrets is not its copy/, inCi(`${filesStep}        shell: bash\n`, filesStep)],
    'the weekly step without pipefail': [/weekly-scan\.yml: the job secrets is not its copy/, inWeekly(`${weeklyStep}        shell: bash\n`, weeklyStep)],
    'another shell': [/ci\.yml: the job secrets is not its copy/, inCi(`${filesStep}        shell: bash\n`, `${filesStep}        shell: sh\n`)],
    'a default shell for the file': [/ci\.yml: a workflow-level defaults/, () => [`defaults:\n  run:\n    shell: sh\n${ci}`, weekly]],
    'a default shell for the job': [/ci\.yml: the job secrets has defaults/, inCi(ciJob, ciJob.replace('    steps:', '    defaults:\n      run:\n        shell: sh\n    steps:'))],
    'env on the job': [/weekly-scan\.yml: the job secrets has env/, inWeekly(weeklyJob, weeklyJob.replace('    permissions:', '    env:\n      BASH_ENV: ./x.sh\n    permissions:'))],
    'a setting of the step from outside': [/ci\.yml: a step of the job secrets has env/, inCi(filesStep, `${filesStep}        env:\n          GITLEAKS_CONFIG: /tmp/other.toml\n`)],
    'a line of the command made a comment': [/ci\.yml: the job secrets is not its copy/, atInCi(`          ${HISTORY_LOG} /repo\n`, `          # ${HISTORY_LOG} /repo\n`)],
    'a step before the scan': [/ci\.yml: the job secrets is not its copy/, inCi(historyStep, `      - run: rm -f .gitleaks.toml\n${historyStep}`)],
    'a shallow checkout': [/weekly-scan\.yml: the job secrets is not its copy/, inWeekly('          fetch-depth: 0\n', '          fetch-depth: 1\n')],
    'another image': [/ci\.yml: no pinned gitleaks image/, inCi(image, image.replace('zricethezav', 'someone'), 7)],
    'another image in one call': [/weekly-scan\.yml: the job secrets is not its copy/, atInWeekly(image, image.replace(/@sha256:\w+/, `@sha256:${'e'.repeat(64)}`))],
    'another image in the weekly lockfile call': [/weekly-scan\.yml: the job secrets is not its copy/, atInWeekly(image, image.replace(/@sha256:\w+/, `@sha256:${'e'.repeat(64)}`), true)],
    'a merge key in the job': [/ci\.yml: the job secrets is not its copy/, inCi(ciJob, ciJob.replace('    steps:', '    <<: { if: false }\n    steps:'))],
    'a key twice': [/ci\.yml does not parse/, inCi(ciJob, ciJob.replace('    steps:', '    timeout-minutes: 0\n    steps:'))],
    'another trigger': [/ci\.yml: the top-level on/, inCi('  pull_request:\n', "  pull_request:\n    paths-ignore: ['docs/**']\n")],
    // Review M2: what lets a file, an old list or a size decide what is read.
    'an ignore file by its path': [/ci\.yml: a refused flag/, inCi(filesEnd, filesHead + ' --exit-code 1 --gitleaks-ignore-path /repo/docs .\n')],
    'an ignore file, short form': [/weekly-scan\.yml: a refused flag/, atInWeekly(`--exit-code 1\n          ${everyRef}`, `--exit-code 1 -i /repo/docs\n          ${everyRef}`)],
    'an ignore file for the weekly lockfile scan': [/weekly-scan\.yml: a refused flag/, atInWeekly(`--exit-code 1\n          ${everyRef}`, `--exit-code 1 -i /repo/docs\n          ${everyRef}`, true)],
    'a baseline': [/ci\.yml: a refused flag/, inCi(filesEnd, filesHead + ' --exit-code 1 --baseline-path /repo/known.json .\n')],
    'a baseline, short form': [/ci\.yml: a refused flag/, inCi(filesEnd, filesHead + ' --exit-code 1 -b /repo/known.json .\n')],
  });

  // P2-SEC (Q792), P2-SEC-b (Q790): the canary. Each case changes one thing of it in the real file.
  const canaryStart = '      # The canary runs the pinned image three times';
  const canaryBlock = ci.slice(ci.indexOf(canaryStart), ci.indexOf(canaryEnd) + canaryEnd.length);
  assert.ok(canaryBlock.startsWith(canaryStart) && canaryBlock.endsWith(canaryEnd), 'the canary block of ci.yml');
  const otherDigest = image.replace(/@sha256:\w+/, `@sha256:${'e'.repeat(64)}`);
  const never = (line) => inCi(`          ${line}\n`, '          if false; then\n');
  const NOT_FAILED = /ci\.yml: the canary does not fail the job without its findings/;
  refuses(scans, {
    'no canary': [/ci\.yml: the canary is not the last step/, () => [ci.replace(canaryBlock, ''), weekly]],
    'the canary before the scans': [
      /ci\.yml: the canary is not the last step/,
      () => [change(ci.replace(canaryBlock, ''), historyStep, `${canaryBlock}${historyStep}`), weekly],
    ],
    'the canary on another image': [/ci\.yml: the canary runs another gitleaks image/, atInCi(`            ${image} \\\n`, `            ${otherDigest} \\\n`)],
    'the last canary call on another image': [/ci\.yml: the canary runs another gitleaks image/, atInCi(`            ${image} \\\n`, `            ${otherDigest} \\\n`, true)],
    'the canary without the pinned flags': [/ci\.yml: a scan without the pinned flags/, atInCi('--exit-code 1 . \\\n', '--exit-code 0 . \\\n')],
    'the canary lockfile scan without the pinned flags': [/ci\.yml: a scan without the pinned flags/, atInCi('--exit-code 1 . \\\n', '--exit-code 0 . \\\n', true)],
    'the canary on another folder': [/ci\.yml: the canary without the pinned flags/, atInCi('--exit-code 1 . \\\n', '--exit-code 1 /repo \\\n')],
    'the canary lockfile scan with the main config': [
      /ci\.yml: the canary without the pinned flags/,
      atInCi(`dir --config /repo/${LOCKFILE_CONFIG_FILE} `, 'dir --config /repo/.gitleaks.toml ', true),
    ],
    'the canary on the repository': [/ci\.yml: the canary does not scan its own folders/, atInCi('--volume "$canary:/scan:ro" --workdir /scan', '--workdir /repo')],
    'the integrity lines on the first folder': [/ci\.yml: the canary does not scan its own folders/, inCi('--volume "$sums:/scan:ro"', '--volume "$canary:/scan:ro"')],
    'the canary with network': [/ci\.yml: the canary does not scan its own folders/, atInCi('--network none --volume "$PWD:/repo:ro" --volume "$', '--volume "$PWD:/repo:ro" --volume "$', true)],
    'the canary planted in the checkout': [/ci\.yml: the canary folders are not in RUNNER_TEMP/, inCi('canary="$RUNNER_TEMP/gitleaks-canary"', 'canary="$PWD/gitleaks-canary"')],
    'the integrity lines planted in the checkout': [/ci\.yml: the canary folders are not in RUNNER_TEMP/, inCi('sums="$RUNNER_TEMP/gitleaks-canary-checksums"', 'sums="$PWD/sums"')],
    ...Object.fromEntries(
      [
        'the canary passes on any end of the scan',
        'the canary without the password',
        'the canary without the second Bearer',
        'the canary without the key of qa-di-02',
        'the canary accepts a lockfile finding of .gitleaks.toml',
        'the canary passes on any end of the lockfile scan',
        'the canary without the tarball tokens',
        'the canary without the npm tokens',
        'the canary without the AWS access key ids',
        'the canary without the AWS signatures',
        'the canary without the _authToken settings',
        'the canary accepts a found package or integrity line',
        'the canary accepts a lockfile scan of other files',
        'the canary accepts a found integrity line in the folder of checksums',
      ].map((name, index) => [name, [NOT_FAILED, never(CANARY_CHECKS[index])]]),
    ),
    // Review nit 1: the planted lines are counted by line number, all five of each kind.
    'the tarball tokens counted on any line': [
      NOT_FAILED,
      inCi(`          ${CANARY_CHECKS[6]}\n`, "          planted nexus-high-entropy-key '[0-9]+' 'tokens in a tarball address'\n"),
    ],
    'one tarball token enough': [/ci\.yml: the job secrets is not its copy/, inCi(' -ne 5 ]; then\n', ' -lt 1 ]; then\n')],
    'the token back on the integrity line': [
      /ci\.yml: the job secrets is not its copy/,
      atInCi(String.raw`    resolution: {integrity: sha512-%s}\n' "$n" "$(checksum)"`, String.raw`    resolution: {integrity: sha512-%s, tarball: x?token=%s}\n' "$n" "$(checksum)" "$(made_up)"`),
    ],
    'the canary always passes': [/ci\.yml: the canary does not fail the job without its findings \(exit\)/, inCi(canaryEnd, '          exit 0\n')],
    'the canary may fail': [/ci\.yml: a step of the job secrets has continue-on-error/, inCi(`      - name: ${CANARY_STEP}\n`, `      - name: ${CANARY_STEP}\n        continue-on-error: true\n`)],
    'the canary skipped': [/ci\.yml: a step of the job secrets has if/, inCi(`      - name: ${CANARY_STEP}\n`, `      - name: ${CANARY_STEP}\n        if: false\n`)],
    'a planted value written out': [/ci\.yml: the job secrets is not its copy/, inCi('"$n" "$(made_up)"\n          done > "$canary/apps/api/test/config.test.ts"', '"$n" "made-up-value"\n          done > "$canary/apps/api/test/config.test.ts"')],
    'a checksum with its slashes, so that it is no finding without the allow-list': [/ci\.yml: the job secrets is not its copy/, inCi("| tr '/' 'A'; }", '; }')],
    'large files skipped': [/weekly-scan\.yml: a refused flag/, atInWeekly(`--exit-code 1\n          ${everyRef}`, `--exit-code 1 --max-target-megabytes 1\n          ${everyRef}`)],
  });

  // P2-SEC-b (Q790): the lockfile scans of ci.yml. Each case changes one thing of the real file.
  const lockHistoryStep = '      - name: Lockfile secret scan of the whole history (gitleaks)\n';
  const lockFilesStep = '      - name: Lockfile secret scan of the checked-out files (gitleaks)\n';
  const lockFilesEnd = `dir --config /repo/${LOCKFILE_CONFIG_FILE} --verbose --redact --ignore-gitleaks-allow --no-banner --exit-code 1 .\n`;
  const lockHistory = `git --config /repo/${LOCKFILE_CONFIG_FILE} `;
  const stepOf = (name) => ci.slice(ci.indexOf(name), ci.indexOf('      - name: ', ci.indexOf(name) + name.length));
  const lockComment = '      # P2-SEC-b: the lockfiles, which the two scans above never read (Q790). Same image and flags, another config.\n';
  refuses(scans, {
    'no lockfile scan of the history': [/ci\.yml: one scan of the history with \/repo\/\.gitleaks-lockfiles\.toml/, inCi(stepOf(lockHistoryStep), '')],
    'no lockfile scan of the files': [/ci\.yml: one lockfile scan of the checked-out files/, inCi(stepOf(lockFilesStep), '')],
    'no lockfile scans at all': [/ci\.yml: one scan of the history with/, () => [ci.replace(lockComment + stepOf(lockHistoryStep) + stepOf(lockFilesStep), ''), weekly]],
    'the lockfile history with the main config': [/ci\.yml: one scan of the history with/, inCi(lockHistory, 'git --config /repo/.gitleaks.toml ')],
    'the lockfile files with the main config': [/ci\.yml: one lockfile scan of the checked-out files/, inCi(lockFilesEnd, lockFilesEnd.replace(LOCKFILE_CONFIG_FILE, '.gitleaks.toml'))],
    'the lockfile files on one folder': [/ci\.yml: one lockfile scan of the checked-out files/, inCi(lockFilesEnd, lockFilesEnd.replace(' .\n', ' apps\n'))],
    'the lockfile history on one branch of its own': [/ci\.yml: the log options of the history scan/, atInCi('--full-history --text HEAD', '--full-history --text main', true)],
    'the lockfile scan may fail': [/ci\.yml: a step of the job secrets has continue-on-error/, inCi(lockFilesStep, `${lockFilesStep}        continue-on-error: true\n`)],
    'the lockfile scan skipped': [/ci\.yml: a step of the job secrets has if/, inCi(lockHistoryStep, `${lockHistoryStep}        if: false\n`)],
    'the lockfile scan hears gitleaks:allow': [/ci\.yml: a scan without --ignore-gitleaks-allow/, inCi(lockFilesEnd, lockFilesEnd.replace(' --ignore-gitleaks-allow', ''))],
    'a lockfile finding that does not fail': [/ci\.yml: a scan without the pinned flags/, inCi(lockFilesEnd, lockFilesEnd.replace('--exit-code 1', '--exit-code 0'))],
    'a pipe behind the lockfile scan': [/ci\.yml: one lockfile scan of the checked-out files/, inCi(lockFilesEnd, lockFilesEnd.replace(' .\n', ' . | cat\n'))],
    'a baseline for the lockfiles': [/ci\.yml: a refused flag/, inCi(lockFilesEnd, lockFilesEnd.replace(' .\n', ' --baseline-path /repo/known.json .\n'))],
    'the lockfile scan with network': [/ci\.yml: the job secrets is not its copy/, () => [change(ci, stepOf(lockFilesStep), stepOf(lockFilesStep).replace('--network none ', '')), weekly]],
  });

  // Q788: the lockfile scan of every branch and tag in weekly-scan.yml, the last step of its job secrets.
  const weeklyLockStep = '      - name: Lockfile secret scan of every branch and tag (gitleaks)\n';
  const weeklyLockComment = "      # P2-SEC-b (Q788, Q790): the lockfiles of every branch and tag, which the step above never reads (gitleaks'\n";
  const weeklyLock = weekly.slice(weekly.indexOf(weeklyLockStep), weekly.indexOf('\n\n', weekly.indexOf(weeklyLockStep)) + 1);
  assert.ok(weeklyLock.startsWith(weeklyLockStep) && weeklyLock.endsWith(everyRef), 'the lockfile step of weekly-scan.yml');
  const inWeeklyLock = (from, to) => () => [ci, change(weekly, weeklyLock, change(weeklyLock, from, to))];
  refuses(scans, {
    'no weekly lockfile scan': [/weekly-scan\.yml: one scan of the history with \/repo\/\.gitleaks-lockfiles\.toml/, inWeekly(weeklyLock, '')],
    'the weekly lockfile scan with the main config': [
      /weekly-scan\.yml: one scan of the history with/,
      inWeeklyLock(`git --config /repo/${LOCKFILE_CONFIG_FILE} `, 'git --config /repo/.gitleaks.toml '),
    ],
    'the weekly lockfile scan before the other': [
      /weekly-scan\.yml: the job secrets is not its copy/,
      () => [ci, change(change(weekly, weeklyLock, ''), weeklyStep, weeklyLock + weeklyStep)],
    ],
    'the weekly lockfile scan skipped': [/weekly-scan\.yml: a step of the job secrets has if/, inWeeklyLock(weeklyLockStep, `${weeklyLockStep}        if: false\n`)],
    'the weekly lockfile scan on the daily schedule only': [
      /weekly-scan\.yml: a step of the job secrets has if/,
      inWeeklyLock(weeklyLockStep, `${weeklyLockStep}        if: \${{ github.event.schedule == '47 2 * * *' }}\n`),
    ],
    'the weekly lockfile scan may fail': [/weekly-scan\.yml: a step of the job secrets has continue-on-error/, inWeeklyLock(weeklyLockStep, `${weeklyLockStep}        continue-on-error: true\n`)],
    'the weekly lockfile scan with network': [/weekly-scan\.yml: the job secrets is not its copy/, inWeeklyLock('--network none ', '')],
    'the weekly lockfile scan without its value hidden': [/weekly-scan\.yml: a scan without --verbose --redact/, inWeeklyLock('--verbose --redact ', '--verbose ')],
    'a weekly lockfile finding that does not fail': [/weekly-scan\.yml: a scan without the pinned flags/, inWeeklyLock('--exit-code 1', '--exit-code 0')],
  });
  assert.ok(weekly.includes(weeklyLockComment), 'the comment of the weekly lockfile step');

  // .gitleaksignore and .gitattributes.
  checkNoIgnoreFile(['.gitleaks.toml', 'docs/.gitleaks.md', 'apps/web/gitleaksignore.ts']);
  refuses(checkNoIgnoreFile, {
    'an ignore file at the root': [/a \.gitleaksignore file/, () => ['.gitleaks.toml', '.gitleaksignore']],
    'an ignore file in a folder': [/a \.gitleaksignore file/, () => ['apps/api/test/.gitleaksignore']],
    'an ignore file in capitals': [/a \.gitleaksignore file/, () => ['docs/.GitleaksIgnore']],
  });
  const root = '* text=auto eol=lf\n';
  checkAttributes([], () => assert.fail('nothing to read'));
  checkAttributes(['.gitattributes', 'docs/gitattributes.md'], () => root);
  refuses(([files, text]) => checkAttributes(files, () => text), {
    'source files shown as binary': [/an attribute that changes how a diff is shown/, () => [['.gitattributes'], `${root}*.ts -diff\n`]],
    'a binary macro': [/an attribute that changes how a diff is shown/, () => [['.gitattributes'], `${root}*.json binary\n`]],
    'a diff driver': [/an attribute that changes how a diff is shown/, () => [['.gitattributes'], `${root}*.yml diff=none\n`]],
    'one in a folder': [/a \.gitattributes besides the one at the root/, () => [['.gitattributes', 'apps/api/.gitattributes'], root]],
    'another attribute': [/\.gitattributes is not its copy/, () => [['.gitattributes'], `${root}*.mjs eol=crlf\n`]],
  });

  // The daily schedule starts the job secrets and nothing else.
  const daily = " github.event.schedule != '47 2 * * *'";
  const gate = (from, to) => () => change(weekly, from, to);
  refuses(checkDailyGate, {
    'audit every day': [/the gate of the job audit/, gate(`    if: \${{${daily} }}\n`, '')],
    'records every day': [/the gate of the job records/, gate(` &&${daily} }}`, ' }}')],
    'audit gated on another schedule': [/the gate of the job audit/, gate(`    if: \${{${daily} }}`, "    if: ${{ github.event.schedule != '47 3 * * *' }}")],
    'images without records': [/the job images without records/, gate('    needs: records\n', '')],
    'images whatever records found': [/the gate of the job images/, gate("    if: ${{ needs.records.outputs.found == 'true' }}\n", '')],
    'the daily schedule at another time': [/the schedules/, gate("    - cron: '47 2 * * *'", "    - cron: '47 4 * * *'")],
    'a third schedule': [/the schedules/, gate("    - cron: '47 2 * * *'\n", "    - cron: '47 2 * * *'\n    - cron: '5 5 * * *'\n")],
    'a fifth job': [/the jobs/, () => `${weekly}\n  extra:\n    runs-on: ubuntu-latest\n`],
    'a gate hidden behind a comment line': [/the gate of the job audit/, gate(`    if: \${{${daily} }}\n`, "  # the job records\n    if: ${{ always() }}\n")],
  });
});

test('review L2: every checkout of every workflow is one pinned commit and leaves no credential behind', () => {
  const folder = new URL('../../.github/workflows/', import.meta.url);
  const checkouts = [];
  for (const file of readdirSync(folder)) {
    const text = readFileSync(new URL(file, folder), 'utf8');
    const steps = checkoutsOf(parseWorkflow(text, file));
    assert.equal(steps.length, text.split('actions/checkout@').length - 1, `${file}: a checkout that was not read`);
    for (const step of steps) {
      assert.equal(step.with?.['persist-credentials'], false, `${file}: ${step.uses}`);
      checkouts.push(step.uses);
    }
  }
  assert.ok(checkouts.length >= 16, `${checkouts.length} checkouts read`);
  assert.equal(new Set(checkouts).size, 1, 'every checkout is the same commit');
  assert.match(checkouts[0], /^actions\/checkout@[0-9a-f]{40}$/);
});

test('L5, M1: the Nexus secret rules pass on every tracked file, and the allow-list is narrow', () => {
  const config = parseConfig(readRepo('.gitleaks.toml'));
  const { rules, findings } = nexusSecretRules(config);
  assert.deepEqual(rules.map((r) => r.id).sort(), [
    'nexus-bearer-token',
    'nexus-database-url-password',
    'nexus-datoms-token',
    'nexus-high-entropy-key',
  ]);
  // An allow-list names its files: no entry for a whole kind of file.
  for (const { allow } of rules) {
    for (const path of allow.flatMap((a) => a.paths)) {
      assert.match(path.source, /^\^.*\$$/, `not one exact file: ${path.source}`);
      assert.doesNotMatch(path.source, /\.\*|\[\^|\(\?:/, `not one exact file: ${path.source}`);
    }
  }

  // The whole config, and the repository: no ignore file, no .gitattributes that hides a diff.
  checkGitleaksConfig(readRepo('.gitleaks.toml'));
  const root = new URL('../../', import.meta.url);
  const files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
  checkNoIgnoreFile(files);
  checkAttributes(files, readRepo);
  const found = [];
  for (const file of files) {
    if (/\.(png|jpe?g|pdf|docx|xlsx|woff2?|ico)$/i.test(file)) continue;
    let text;
    try {
      text = readFileSync(new URL(file, root), 'utf8');
    } catch {
      continue; // deleted in the work folder
    }
    text.split('\n').forEach((line, index) => {
      if (line.length > 5000) return;
      for (const id of findings(file, line)) found.push(`${file}:${index + 1} ${id}`);
    });
  }
  // Locations only: a finding is never printed with its text.
  assert.deepEqual(found, []);

  // An allow-list by commit names whole commit ids, and opens no file: the shared URL list of the database tests
  // had a made-up password in one commit, and a password written into it again is still a finding.
  const dbRule = config.rules.find((rule) => rule.id === 'nexus-database-url-password');
  assert.deepEqual(dbRule.allowlists.flatMap((list) => list.commits ?? []), ['5d67cd8ba129cf19ff71218776a2b40907563eee']);
  const withPassword = ['postgresql://someone', 'made-up-value@db.example.com/nexus'].join(':');
  assert.deepEqual(findings('db/test/entra-url-cases.json', `"url": "${withPassword}"`), ['nexus-database-url-password']);
  assert.deepEqual(findings('db/test/entra-url-cases.json', '"url": "postgresql://someone:<password>@db.example.com/nexus"'), []);

  // M1: the three lines of ci.yml with the login of the throw-away database (the ci job, its schema check, and the
  // test jobs) are allowed as whole lines...
  const ci = readRepo('.github/workflows/ci.yml').split('\n');
  const login = ci.filter((line) => line.includes('postgres://postgres:'));
  // By the name of the setting and in the order of the file, not by line number: steps above them come and go.
  assert.deepEqual(
    login.map((line) => /^\s+(\w+): postgres:/.exec(line)?.[1]),
    ['TEST_DATABASE_ADMIN_URL', 'DATABASE_ADMIN_URL', 'TEST_DATABASE_ADMIN_URL'],
  );
  const stand = rules.find((r) => r.id === 'nexus-database-url-password');
  assert.equal(stand.allow.find((a) => a.paths.some((path) => path.test('.github/workflows/ci.yml'))).target, 'line');
  for (const line of login) {
    assert.match(line, stand.regex);
    assert.deepEqual(findings('.github/workflows/ci.yml', line), []);
    // gitleaks may hand the line over with the newline before it: still the whole line.
    assert.ok(new RegExp(CI_DATABASE_LINE).test(`\n${line}`), line);
  }
  // ...of ci.yml only (review L2): the same line in another workflow, in the code or in a test is a finding.
  for (const file of ['.github/workflows/e2e.yml', '.github/workflows/ci.yml.txt', 'apps/api/src/config/env.ts', 'docs/ci.yml']) {
    assert.deepEqual(findings(file, login[0]), ['nexus-database-url-password'], file);
  }
  // ...and nothing else is: another password, another host, another port, another file, or a second address on
  // the same line (P1-GITLEAKS-PIN: the allow-list reads the whole line, from its start to its end).
  const word = ['made', 'up', 'word'].join('-');
  // Put together here, so that this file holds no such address itself.
  const ciLogin = ['postgres://postgres', 'postgres@localhost'].join(':');
  const second = `postgres://nexus_api:${word}@psql-nexus-prod.example:5432/nexus`;
  const refused = [
    `DATABASE_URL: ${second}`,
    `DATABASE_ADMIN_URL: postgres://postgres:${word}@localhost:5432/postgres`,
    `DATABASE_ADMIN_URL: ${ciLogin}.evil.example:5432/postgres`,
    `DATABASE_ADMIN_URL: ${ciLogin}:6543/postgres`,
    `url = "postgresql://nexusadmin:${word}@db.example/nexus?sslmode=verify-full"`,
  ];
  for (const line of refused) {
    for (const file of ['.github/workflows/ci.yml', 'apps/api/src/config/env.ts', 'apps/api/test/new.test.ts']) {
      assert.deepEqual(findings(file, line), ['nexus-database-url-password'], `${file}: ${line}`);
    }
  }
  const twoOnOneLine = `      DATABASE_ADMIN_URL: ${ciLogin}:5432/postgres ${second}`;
  assert.deepEqual(findings('.github/workflows/ci.yml', twoOnOneLine), ['nexus-database-url-password', 'nexus-database-url-password']);
  // Without the anchors, the allowed login would let the second address through.
  const unanchored = structuredClone(config);
  unanchored.rules.at(-1).allowlists.at(-1).regexes = ['postgres://postgres:p{1}ostgres@localhost:5432/'];
  assert.deepEqual(nexusSecretRules(unanchored).findings('.github/workflows/ci.yml', twoOnOneLine), []);
});

test('review L1: the weekly scan has an environment of its own, limited to main', () => {
  const scan = {
    'environments/scan': {
      deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
      protection_rules: [{ type: 'branch_policy' }],
    },
    'environments/scan/deployment-branch-policies': {
      total_count: 1,
      branch_policies: [{ name: 'main', type: 'branch' }],
    },
  };
  checks(scan).environment('scan');
  // GitHub made it by itself, open to every branch: refused before the image job can sign in.
  const open = set(scan, 'environments/scan', { deployment_branch_policy: null });
  assert.throws(() => checks(open).environment('scan'), /Selected branches/);
  assert.throws(() => checks({}).environment('scan'), /does not exist/);
  assert.throws(() => checks(scan).environment('staging'), /dev, prod or scan/);

  const weekly = parseWorkflow(readRepo('.github/workflows/weekly-scan.yml'), 'weekly-scan.yml');
  // The only job that signs in uses `scan`, never the identity that can release.
  same(
    Object.values(weekly.jobs).map((job) => job.environment).filter(Boolean),
    ['scan'],
    'weekly-scan.yml: the environments',
  );
  assert.ok(weekly.jobs.records.steps.some((step) => step.run?.includes('release-checks.mjs environment scan')));
  assert.equal(weekly.jobs.records.permissions['id-token'], undefined);
  assert.equal(weekly.jobs.images.needs, 'records');
  assert.equal(weekly.jobs.images.if, "${{ needs.records.outputs.found == 'true' }}");
});

test('P2-36a review L4: perf.yml runs by hand or by the label perf-full only, reads only, and pins what ci.yml pins', () => {
  const text = readRepo('.github/workflows/perf.yml');
  const perf = parseWorkflow(text, 'perf.yml');
  same(Object.keys(perf).sort(), ['jobs', 'name', 'on', 'permissions'], 'perf.yml: the top-level keys');
  same(perf.name, 'perf', 'perf.yml: the name');
  same(perf.on, { workflow_dispatch: null, pull_request: { types: ['labeled'] } }, 'perf.yml: by hand or by a label only');
  same(perf.permissions, { contents: 'read' }, 'perf.yml: the permissions');
  same(Object.keys(perf.jobs), ['perf-full'], 'perf.yml: the jobs');
  const job = perf.jobs['perf-full'];
  // A label starts it only when the label is perf-full (only people with write access add labels).
  same(job.if, "github.event_name == 'workflow_dispatch' || github.event.label.name == 'perf-full'", 'perf.yml: the gate');
  assert.equal(job.permissions, undefined, 'perf.yml: the job takes the permissions of the file');
  assert.doesNotMatch(text, /\$\{\{\s*secrets\./, 'perf.yml: no secret');
  assert.ok(job.steps.some((step) => step.run === 'pnpm perf:full'), 'perf.yml: runs pnpm perf:full');
  // The same pinned upload as ci.yml's, and the same one checkout (the checkout test above holds the commit).
  const uploadOf = (workflow) =>
    Object.values(workflow.jobs).flatMap((j) => j.steps ?? []).map((s) => s.uses).filter((u) => u?.startsWith('actions/upload-artifact@'));
  const ci = parseWorkflow(readRepo('.github/workflows/ci.yml'), 'ci.yml');
  same([...new Set(uploadOf(perf))], [...new Set(uploadOf(ci))], 'perf.yml: the upload-artifact pin');
  same(checkoutsOf(perf).map((s) => s.uses), [checkoutsOf(ci)[0].uses], 'perf.yml: one checkout, the pinned one');
  // perf:full is no longer a job of ci.yml, so a perf run does not run the whole suite again.
  assert.equal(ci.jobs['perf-full'], undefined, 'ci.yml: no perf-full job');
});

test('P2-SEC-b: the lockfile scan reads every pnpm-lock.yaml and nothing else, and allows only their integrity lines', () => {
  const toml = readRepo(LOCKFILE_CONFIG_FILE);
  checkLockfileConfig(toml);
  const { rules, findings } = nexusSecretRules(parseConfig(toml, LOCKFILE_CONFIG_FILE));
  // The four rules of .gitleaks.toml, each limited to the lockfiles, then the four lockfile-only rules.
  same(
    rules.map((rule) => rule.id),
    [...GITLEAKS_CONFIG.rules, ...LOCKFILE_ONLY_RULES].map((rule) => rule.id),
    'the rules of the lockfile scan',
  );
  // Put together here, so that this file holds no long text and no address with a password itself.
  const token = ['aB3dE5fG7hJ9kL1m', 'N2pQ4rS6tU8vW0xYz'].join('');
  const sum = createHash('sha512').update('nexus').digest('base64');
  const tarball = `    resolution: {tarball: https://registry.example/x.tgz?token=${token}}`;
  for (const lock of LOCKFILES) {
    same(findings(lock, `    resolution: {integrity: sha512-${sum}}`), [], lock);
    same(findings(lock, tarball), ['nexus-high-entropy-key'], lock);
    same(findings(lock, `    resolution: {integrity: sha512-${sum}} ${token}`), ['nexus-high-entropy-key'], lock);
    // A Bearer token in a lockfile is found by both rules, as in .gitleaks.toml.
    same(findings(lock, `    authorization: Bearer ${token}`).sort(), ['nexus-bearer-token', 'nexus-high-entropy-key'], lock);
  }
  // Every pnpm-lock.yaml, at any depth, is read; the integrity lines are allowed in the two lockfiles only.
  same(findings('apps/web/pnpm-lock.yaml', tarball), ['nexus-high-entropy-key'], 'a lockfile in a folder');
  // Review nit 2: registry credentials, put together here so that this file holds none of them.
  const upper = 'QWERTYUIOPASDFGH';
  const npm = ['npm_Ab1Cd2Ef3Gh4Ij5Kl6', 'Mn7Op8Qr9St0Uv1Wx2'].join('');
  const hex = 'a1'.repeat(32);
  for (const lock of LOCKFILES) {
    same(findings(lock, `    awsKey: ${['AKIA', upper].join('')}`), ['nexus-lockfile-aws-access-key'], lock);
    same(findings(lock, `    tarball: https://bucket.example/x.tgz?${['X-Amz-Signature', hex].join('=')}`), ['nexus-lockfile-aws-signature'], lock);
    same(findings(lock, `    npmToken: ${npm}`).sort(), ['nexus-high-entropy-key', 'nexus-lockfile-npm-token'], lock);
    same(findings(lock, `    //registry.example/:${['_authToken', 'abc123'.repeat(2)].join('=')}`), ['nexus-lockfile-auth-token'], lock);
    same(findings(lock, `    "_authToken": "${['$', '{NPM_TOKEN}'].join('')}"`), ['nexus-lockfile-auth-token'], lock);
    // The same names without a value, or a text that only looks alike, are no finding.
    for (const line of ['    _authToken:', `    ${['_authToken', 'abc123'].join('=')}`, `    awsKey: ${['AKIA', upper.slice(0, 15)].join('')}`, `    ${['npm', 'short'].join('_')}`]) {
      same(findings(lock, line), [], `${lock}: ${line}`);
    }
  }
  // Every other file is left to .gitleaks.toml: its made-up values are no finding here.
  for (const file of ['apps/api/test/qa-di-02-data-issue-db.test.ts', 'apps/api/src/config/env.ts', 'pnpm-lock.yaml.bak', 'docs/pnpm-lock.md']) {
    same(findings(file, `const key = '${token}';`), [], file);
    same(findings(file, `const npm = '${npm}';`), [], file);
  }

  // The tracked lockfiles, as checked out: no finding (CI runs gitleaks itself on them and on their history).
  const root = new URL('../../', import.meta.url);
  const tracked = execFileSync('git', ['ls-files', '-z', '--', '*pnpm-lock.yaml'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
  same(tracked, LOCKFILES, 'the tracked lockfiles');
  const found = [];
  for (const file of tracked) {
    readFileSync(new URL(file, root), 'utf8')
      .split('\n')
      .forEach((line, index) => {
        for (const id of findings(file, line)) found.push(`${file}:${index + 1} ${id}`);
      });
  }
  // Locations only: a finding is never printed with its text.
  same(found, [], 'findings in the tracked lockfiles');
});

test('P2-SEC: the narrowed allow-lists allow their made-up values only, not their whole files', () => {
  const { findings } = nexusSecretRules();
  // Put together here, so that this file holds no long text and no address with a password itself.
  const token = ['aB3dE5fG7hJ9kL1m', 'N2pQ4rS6tU8vW0xYz'].join('');
  // A checksum as a lockfile writes it: base64 of 64 bytes, 88 characters with `==`.
  const sum = createHash('sha512').update('nexus').digest('base64');
  assert.match(sum, /^[A-Za-z0-9+/]{86}==$/);
  // The lockfiles: the integrity line, and only it.
  for (const lock of LOCKFILES) {
    assert.deepEqual(findings(lock, `    resolution: {integrity: sha512-${sum}}`), [], lock);
    assert.deepEqual(findings(lock, `    resolution: {tarball: https://registry.example/x.tgz?token=${token}}`), ['nexus-high-entropy-key'], lock);
    assert.deepEqual(findings(lock, `    resolution: {integrity: sha512-${sum}} ${token}`), ['nexus-high-entropy-key'], lock);
    assert.deepEqual(findings(lock, `    resolution: {integrity: sha512-${token}}`), ['nexus-high-entropy-key'], lock);
  }
  // One API test: the character set, not another long text.
  const charset = ['abcdefghijklmnopqrstuvwxyz', '0123456789'].join('');
  assert.deepEqual(findings('apps/api/test/qa-di-02-data-issue-db.test.ts', `  ...'${charset} .,-',`), []);
  assert.deepEqual(findings('apps/api/test/qa-di-02-data-issue-db.test.ts', `const key = '${token}';`), ['nexus-high-entropy-key']);
  // The bearer test: its one made-up token (a JWT with no signature), not another.
  const jwt = ['eyJhbGciOiJub25lIn0', 'eyJzdWIiOiJ4In0', ''].join('.');
  const bearer = (value) => `        headers: { authorization: 'Bearer ${value}' },`;
  assert.deepEqual(findings('apps/api/test/qa-di-03-create.test.ts', bearer(jwt)), []);
  // A long token is also a long random text: both rules find it.
  assert.deepEqual(findings('apps/api/test/qa-di-03-create.test.ts', bearer(token)).sort(), ['nexus-bearer-token', 'nexus-high-entropy-key']);
  assert.deepEqual(findings('apps/api/test/qa-di-04.test.ts', bearer(jwt)), ['nexus-bearer-token']);
  // The database tests: their made-up passwords, not another one.
  const address = (password) => `const url = '${['postgres://nexus', password].join(':')}@localhost:5432/nexus';`;
  for (const password of DATABASE_TEST_PASSWORDS) {
    assert.deepEqual(findings('apps/api/test/config.test.ts', address(password)), [], password);
    assert.deepEqual(findings('apps/api/src/config/env.ts', address(password)), ['nexus-database-url-password'], password);
  }
  for (const password of ['hunter3', 'secret-2', 'made-up-value2', 'pw3']) {
    assert.deepEqual(findings('apps/api/test/config.test.ts', address(password)), ['nexus-database-url-password'], password);
  }
});

/*
 * P2-SEC: a workflow that a pull request starts never names a secret. A pull request runs the code of its branch,
 * so a secret within its reach could be read by that code. GitHub gives no secret to a pull request from a fork,
 * but a branch of this repository gets them all; this test keeps them out of every such workflow, and of every
 * workflow of this repository that one of them calls. None names `secrets.GITHUB_TOKEN` today, so none is allowed:
 * a job that needs the token uses `github.token` and its `permissions`.
 */
const PULL_REQUEST_EVENTS = new Set(['pull_request', 'pull_request_target']);
/** The workflows that a pull request starts today. A new one is checked as well; this list says which they are. */
const PULL_REQUEST_WORKFLOWS = ['ci.yml', 'e2e.yml', 'model-bench.yml', 'perf.yml'];
const eventsOf = (on) => (typeof on === 'string' ? [on] : Array.isArray(on) ? on : Object.keys(on ?? {}));
/** Every key and every text of parsed data (comments are gone, so a comment that says `secrets.` is no use). */
function textsOf(value) {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(textsOf);
  if (value !== null && typeof value === 'object') return Object.entries(value).flatMap(([key, inner]) => [key, ...textsOf(inner)]);
  return [];
}
// `secrets.X`, `secrets['X']`, `toJSON(secrets)` or `secrets` anywhere in a `${{ }}`; not `needs.secrets.result`
// (the job `secrets` of ci.yml) and not the word in a script.
const SECRET_USE = /(?<![\w.-])secrets\s*[.[]|\(\s*secrets\s*\)|\$\{\{[^}]*(?<![\w.-])secrets(?![\w-])/i;
const LOCAL_WORKFLOW = /^\.\/\.github\/workflows\/([^/@]+)$/;

/** `workflows`: the file name of each workflow and its text. */
function checkPullRequestSecrets(workflows) {
  const parsed = Object.fromEntries(Object.entries(workflows).map(([file, text]) => [file, parseWorkflow(text, file)]));
  const reached = Object.keys(parsed).filter((file) => eventsOf(parsed[file].on).some((event) => PULL_REQUEST_EVENTS.has(event)));
  assert.ok(reached.length > 0, 'no workflow that a pull request starts');
  for (let i = 0; i < reached.length; i += 1) {
    const file = reached[i];
    for (const [name, job] of Object.entries(parsed[file].jobs ?? {})) {
      // `secrets: inherit` or a list of secrets handed to a called workflow.
      assert.equal(job?.secrets, undefined, `${file}: a pull request starts it, and its job ${name} hands secrets on`);
      const called = typeof job?.uses === 'string' ? LOCAL_WORKFLOW.exec(job.uses)?.[1] : undefined;
      if (called !== undefined && !reached.includes(called)) {
        assert.ok(parsed[called], `${file}: its job ${name} calls ${called}, which is not read`);
        reached.push(called);
      }
    }
    const named = textsOf(parsed[file]).filter((text) => SECRET_USE.test(text));
    assert.equal(named.length, 0, `${file}: a pull request starts it, and it names a secret`);
  }
  return reached;
}

test('P2-SEC: no workflow that a pull request starts names a secret', () => {
  const folder = new URL('../../.github/workflows/', import.meta.url);
  const workflows = Object.fromEntries(
    readdirSync(folder)
      .filter((file) => /\.ya?ml$/.test(file))
      .map((file) => [file, readFileSync(new URL(file, folder), 'utf8')]),
  );
  same(checkPullRequestSecrets(workflows).sort(), PULL_REQUEST_WORKFLOWS, 'the pull request workflows');

  const e2e = workflows['e2e.yml'];
  const step = '      - name: x\n        run: echo';
  const withStep = (text) => ({ ...workflows, 'e2e.yml': change(e2e, '\njobs:\n', `\njobs:\n  extra:\n    runs-on: ubuntu-latest\n    steps:\n${step}\n${text}`) });
  const SECRET = /^e2e\.yml: a pull request starts it, and it names a secret/;
  refuses(checkPullRequestSecrets, {
    'a secret in an env': [SECRET, () => withStep('        env:\n          KEY: ${{ secrets.DATOMS_TOKEN }}\n')],
    'a secret by index': [SECRET, () => withStep("        env:\n          KEY: ${{ secrets['DATOMS_TOKEN'] }}\n")],
    'every secret as JSON': [SECRET, () => withStep('        env:\n          ALL: ${{ toJSON(secrets) }}\n')],
    'the GitHub token as a secret': [SECRET, () => withStep('        env:\n          GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}\n')],
    'a secret in a condition': [SECRET, () => withStep("        if: secrets.DATOMS_TOKEN != ''\n")],
    'a secret in a script': [SECRET, () => withStep('      - run: echo "${{ secrets.X }}"\n')],
    'secrets handed on': [
      /^e2e\.yml: a pull request starts it, and its job call hands secrets on/,
      () => ({ ...workflows, 'e2e.yml': change(e2e, '\njobs:\n', '\njobs:\n  call:\n    uses: ./.github/workflows/build-web.yml\n    secrets: inherit\n') }),
    ],
    'a secret in a called workflow': [
      /^build-web\.yml: a pull request starts it, and it names a secret/,
      () => ({
        ...workflows,
        'e2e.yml': change(e2e, '\njobs:\n', '\njobs:\n  call:\n    uses: ./.github/workflows/build-web.yml\n'),
        'build-web.yml': change(workflows['build-web.yml'], '\njobs:\n', '\njobs:\n  extra:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ${{ secrets.X }}\n'),
      }),
    ],
  });
  // Started by a pull request in any of the three forms of `on`.
  for (const on of ['on: pull_request_target', 'on: [push, pull_request]', 'on:\n  pull_request_target:\n    types: [opened]']) {
    const text = `name: x\n${on}\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo \${{ secrets.X }}\n`;
    assert.throws(() => checkPullRequestSecrets({ 'x.yml': text }), /x\.yml: a pull request starts it, and it names a secret/, on);
  }
  // The job `secrets` of ci.yml, the word in a script and `github.token` are not secrets.
  const fine = 'name: x\non: pull_request\njobs:\n  secrets:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo "no secrets here"\n        env:\n          GH_TOKEN: ${{ github.token }}\n  next:\n    needs: secrets\n    if: needs.secrets.result == \'success\'\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ${{ needs.secrets.outputs.x }}\n';
  same(checkPullRequestSecrets({ 'x.yml': fine }), ['x.yml'], 'a workflow with no secret');
});
