// node --test infra/scripts/*.test.mjs    (no GitHub, no Azure, no Docker)
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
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
  const read = (file) => readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
  // Go syntax to JavaScript: (?i) becomes the flag, (?P<name> becomes (?<name>.
  const js = (go) => new RegExp(go.replace('(?i)', '').replaceAll('(?P<', '(?<'), 'i');
  const gitleaks = /id = "nexus-datoms-token"[^]*?regex = '''(.+)'''/.exec(read('.gitleaks.toml'));
  const trivy = [...read('.github/trivy-secret.yaml').matchAll(/^ {4}regex: '(.+)'$/gm)];
  assert.equal(trivy.length, 2);
  const image = trivy.map(([, go]) => js(go.replaceAll("''", "'")));
  const rules = { repository: [js(gitleaks[1])], image };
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
  checkSecretScans(read('.github/workflows/ci.yml'), read('.github/workflows/weekly-scan.yml'));
  checkDailyGate(read('.github/workflows/weekly-scan.yml'));
  checkValueAllowLists(read('.gitleaks.toml'));
});

/** The text of one job of a workflow: from its name to the next job, or to the comment above the next job. */
function jobOf(text, name, file) {
  const from = text.indexOf(`\n  ${name}:\n`);
  assert.ok(from >= 0, `${file}: no job ${name}`);
  const next = /\n {2}[\w-]+:\n|\n {2}#/.exec(text.slice(from + 1));
  return text.slice(from, next ? from + 1 + next.index : undefined);
}

/**
 * gitleaks, three calls, each with file, line and rule in the log and never the value (--verbose --redact), and
 * each deaf to a `gitleaks:allow` comment in a file (--ignore-gitleaks-allow): only .gitleaks.toml allows a value.
 *  - ci.yml: the whole history of the commit under test (full-history, HEAD), and the files of its tree;
 *  - weekly-scan.yml: every branch and tag (full-history, --all).
 * Nothing narrows them (no --since, no range), and each job fetches the whole history itself.
 */
function checkSecretScans(ciText, weeklyText) {
  const flags = '--config /repo/.gitleaks.toml --verbose --redact --ignore-gitleaks-allow --no-banner --exit-code 1';
  const ci = jobOf(ciText, 'secrets', 'ci.yml');
  // The whole job, word for word (review M3): its settings, its checkout and its gitleaks steps. So a global flag,
  // one more --volume, a pipe behind the call, an `if:`, `continue-on-error` or `env:` on a step or on the job, or
  // a step without `shell: bash` (which gives -eo pipefail) fails here until the copy says the same. Only the
  // comment lines between the steps are left out, and the two pins that Renovate moves are read from the file.
  const docker = 'docker run --rm --network none --volume "$PWD:/repo:ro" --workdir /repo';
  const safe = '--env GIT_CONFIG_COUNT=1 --env GIT_CONFIG_KEY_0=safe.directory --env GIT_CONFIG_VALUE_0=/repo';
  const expected = (job, permissions, steps) => {
    const image = /zricethezav\/gitleaks:v[\d.]+@sha256:[0-9a-f]{64}/.exec(job)?.[0];
    const checkout = /actions\/checkout@[0-9a-f]{40} # v[\d.]+/.exec(job)?.[0];
    return [
      '',
      '  secrets:',
      '    runs-on: ubuntu-latest',
      '    timeout-minutes: 10',
      ...permissions,
      '    steps:',
      `      - uses: ${checkout}`,
      '        with:',
      '          fetch-depth: 0',
      '          persist-credentials: false',
      ...steps.flatMap(([name, ...lines]) => [
        `      - name: ${name}`,
        '        shell: bash',
        '        run: >-',
        ...lines.map((line) => `          ${line === 'IMAGE' ? image : line}`),
      ]),
      '',
    ].join('\n');
  };
  const withoutStepComments = (job) => job.replace(/^ {6}#.*\n/gm, '');
  assert.equal(
    withoutStepComments(ci),
    expected(ci, [], [
      ['Secret scan of the whole history (gitleaks)', docker, safe, 'IMAGE', `git ${flags}`, '--log-opts "--full-history HEAD" /repo'],
      ['Secret scan of the checked-out files (gitleaks)', docker, 'IMAGE', `dir ${flags} .`],
    ]),
    'ci.yml: the job secrets is not its copy in this file',
  );
  const weekly = jobOf(weeklyText, 'secrets', 'weekly-scan.yml');
  assert.equal(
    withoutStepComments(weekly),
    expected(weekly, ['    permissions:', '      contents: read'], [
      ['Secret scan of every branch and tag (gitleaks)', docker, safe, 'IMAGE', `git ${flags}`, '--log-opts "--full-history --all" /repo'],
    ]),
    'weekly-scan.yml: the job secrets is not its copy in this file',
  );
  for (const [file, job, whole] of [
    ['ci.yml', ci, ciText],
    ['weekly-scan.yml', weekly, weeklyText],
  ]) {
    // Review M2: nothing that lets a file or a size decide what is read (.gitleaksignore, a baseline, a size limit).
    assert.doesNotMatch(job, /--gitleaks-ignore-path|--baseline-path|--max-target-megabytes|(^|\s)-[ib](\s|=|$)/m, file);
    // No default for every step of the file that could replace the shell of these steps.
    assert.doesNotMatch(whole, /^defaults:/m, `${file}: defaults`);
  }
  assert.ok(ci.includes(`git ${flags}\n          --log-opts "--full-history HEAD" /repo\n`), 'ci.yml: the history scan');
  assert.ok(ci.includes(`dir ${flags} .\n`), 'ci.yml: the scan of the files');
  const all = jobOf(weeklyText, 'secrets', 'weekly-scan.yml');
  assert.ok(all.includes(`git ${flags}\n          --log-opts "--full-history --all" /repo\n`), 'weekly-scan.yml');
  for (const [file, text, whole, calls] of [
    ['ci.yml', ci, ciText, 2],
    ['weekly-scan.yml', all, weeklyText, 1],
  ]) {
    assert.match(text, /^ {10}fetch-depth: 0$/m, `${file}: the secrets job does not fetch the whole history`);
    assert.equal(text.split('gitleaks:v').length - 1, calls, `${file}: gitleaks calls in the secrets job`);
    assert.equal(text.split(flags).length - 1, calls, `${file}: a gitleaks call without the pinned flags`);
    // Outside its secrets job the file runs no gitleaks and sets no log options.
    assert.equal(whole.split('gitleaks:v').length - 1, calls, `${file}: gitleaks outside the secrets job`);
    assert.equal(whole.split('--log-opts').length - 1, 1, `${file}: --log-opts`);
    assert.doesNotMatch(text, /--since|--max-count|--no-git|--baseline|--enable-rule|continue-on-error|\|\| true/, file);
  }
  // The scan of every branch runs on every trigger of the file.
  assert.doesNotMatch(all, /^ {4}if:/m, 'the job secrets of weekly-scan.yml runs on every trigger');
}

/**
 * weekly-scan.yml has two schedules. The daily one is for the job `secrets` alone: `audit` and `records` say so
 * themselves, and `images` runs only after `records`. Without these lines the audit and the image scan would
 * run every day, and after the first release the image job would sign in to Azure every day.
 */
function checkDailyGate(weeklyText) {
  const daily = '47 2 * * *';
  const crons = [...weeklyText.matchAll(/^ {4}- cron: '(.+)'$/gm)].map((m) => m[1]);
  assert.deepEqual(crons, ['17 3 * * 1', daily]);
  const gate = (name) => /^ {4}if: (.*)$/m.exec(jobOf(weeklyText, name, 'weekly-scan.yml'))?.[1];
  assert.equal(gate('audit'), `\${{ github.event.schedule != '${daily}' }}`);
  assert.equal(gate('records'), `\${{ github.ref == 'refs/heads/main' && github.event.schedule != '${daily}' }}`);
  const images = jobOf(weeklyText, 'images', 'weekly-scan.yml');
  assert.match(images, /^ {4}needs: records$/m);
  assert.equal(gate('images'), "${{ needs.records.outputs.found == 'true' }}");
  // No job besides these four, so none runs daily without a line here.
  assert.deepEqual([...weeklyText.slice(weeklyText.indexOf('\njobs:\n')).matchAll(/^ {2}([\w-]+):$/gm)].map((m) => m[1]), [
    'secrets',
    'audit',
    'records',
    'images',
  ]);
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
  const read = (file) => readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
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

/** A stand-in for gitleaks: the Nexus rules of .gitleaks.toml with their allow-lists, in JavaScript. */
function nexusSecretRules() {
  const text = readFileSync(new URL('../../.gitleaks.toml', import.meta.url), 'utf8');
  const entropy = (s) => {
    const counts = new Map();
    for (const c of s) counts.set(c, (counts.get(c) ?? 0) + 1);
    return [...counts.values()].reduce((h, n) => h - (n / s.length) * Math.log2(n / s.length), 0);
  };
  const quoted = (block) => [...block.matchAll(/'''(.+?)'''/g)].map((m) => m[1]);
  const js = (go) => new RegExp(go.replace('(?i)', ''), go.startsWith('(?i)') ? 'i' : '');
  const rules = text
    .split('[[rules]]')
    .slice(1)
    .map((block) => {
      const [head, ...lists] = block.split('[[rules.allowlists]]');
      const allow = lists.map((list) => ({
        paths: quoted(/paths = \[([^]*?)\]/.exec(list)?.[1] ?? '').map(js),
        regexes: quoted(/regexes = \[([^]*?)\]/.exec(list)?.[1] ?? '').map(js),
        target: /regexTarget = "(\w+)"/.exec(list)?.[1] ?? 'secret',
        // As gitleaks: with AND a list allows only when its files AND its texts match; otherwise either is enough.
        both: /condition = "(\w+)"/.exec(list)?.[1] === 'AND',
      }));
      return {
        id: /id = "([\w-]+)"/.exec(head)[1],
        regex: js(quoted(head)[0]),
        minEntropy: Number(/entropy = ([\d.]+)/.exec(head)?.[1] ?? 0),
        allow,
      };
    });
  /** The ids of the rules that report this line of this file. */
  const findings = (path, line) =>
    rules
      .filter(({ regex, minEntropy, allow }) => {
        const match = regex.exec(line);
        if (!match || entropy(match[1]) < minEntropy) return false;
        const texts = { secret: match[1], match: match[0], line };
        return !allow.some((a) => {
          const file = a.paths.some((p) => p.test(path));
          const value = a.regexes.some((r) => r.test(texts[a.target]));
          return a.both ? file && value : file || value;
        });
      })
      .map((rule) => rule.id);
  return { rules, findings };
}

/**
 * The allow-lists by value of .gitleaks.toml (`[[allowlists]]`), wherever they are in the file, as written: the
 * rule, the condition, the files, the values, and the names of every setting of the list.
 */
function valueAllowLists(toml) {
  return toml
    .split(/^[ \t]*\[\[[ \t]*allowlists[ \t]*\]\].*$/m)
    .slice(1)
    .map((block) => {
      const own = block.split(/^[ \t]*\[/m)[0];
      const quoted = (name) =>
        [...(new RegExp(`^${name} = \\[([^]*?)\\]$`, 'm').exec(own)?.[1] ?? '').matchAll(/'''(.+?)'''/g)].map((m) => m[1]);
      return {
        rule: /^targetRules = \["([\w-]+)"\]$/m.exec(own)?.[1],
        condition: /^condition = "(\w+)"$/m.exec(own)?.[1],
        paths: quoted('paths'),
        values: quoted('regexes'),
        settings: [...own.matchAll(/^[ \t]*([\w.]+)[ \t]*=/gm)].map((m) => m[1]).sort(),
      };
    });
}

/**
 * A copy of every allow-list by value of .gitleaks.toml. A list needs its rule, its exact files AND its exact
 * values, so a new list, another file, a wider value or one value more fails here until this copy says the same:
 * the reviewer of the pull request sees both. The last four are for values on branches that are not in main yet;
 * they are written as in the file (`[-]`, an empty group), so that no long text stands here either.
 */
const JWT = ['^eyJhbGciOiJSUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', '(?:c2lnbmF0dXJl)+$'].join(String.raw`\.`);
const exact = (path) => `^${path.replaceAll('.', String.raw`\.`)}$`;
/** The allow-lists of the four Nexus rules (`[[rules.allowlists]]`): their number. Their files are checked above. */
const RULE_ALLOW_LISTS = 5;
const VALUE_ALLOW_LISTS = [
  {
    rule: 'jwt',
    paths: [
      'apps/api/test/admin-integrations-db.test.ts',
      'apps/api/test/audit-db.test.ts',
      'apps/api/test/audit-sanitize.test.ts',
      'apps/api/test/audit-sanitize-review.test.ts',
      'packages/connectors/core/test/safe-error-codes.test.ts',
      'packages/datoms-client/test/safe-text-codes.test.ts',
    ],
    values: [JWT],
  },
  {
    rule: 'generic-api-key',
    paths: ['infra/modules/keyVault.bicep', 'infra/modules/keyVaultSecretReaders.bicep'],
    values: ['^4633458b-17de-408a-b874-0445c86b69e6$', '^b86a8fe4-44ce-4948-aee5-eccb2c155cd7$'],
  },
  {
    rule: 'generic-api-key',
    paths: ['apps/web/test/map-config-qa.test.tsx'],
    values: ['^qa-placeholder-key-0123456789$'],
  },
  {
    rule: 'nexus-high-entropy-key',
    paths: ['apps/api/test/helpers/auth.ts'],
    values: ['^test-only-ticket-secret[-]0123456789[-]abcdefghij$'],
  },
  {
    rule: 'nexus-high-entropy-key',
    paths: ['apps/api/test/ticket-blob-config.test.ts'],
    values: ['^config-test-secret[-]0123456789[-]ABCDEFGHIJKLMN$', '^config-test-previous[-]0123456789[-]abcdefghijkl$'],
  },
  {
    rule: 'generic-api-key',
    paths: ['apps/worker/test/p2-04-job-runner.test.ts'],
    values: ['^abc123456789$'],
  },
  {
    rule: 'nexus-high-entropy-key',
    paths: ['tools/model-bench/test/aps-hardening.test.ts'],
    values: ['^dXJuOmFkc2sud2lwcHJvZDpmcy5(?:)maWxlOnZmLmFiYz92ZXJzaW9uPTE$'],
  },
].map((list) => ({
  ...list,
  condition: 'AND',
  paths: list.paths.map(exact),
  settings: ['condition', 'description', 'paths', 'regexes', 'targetRules'],
}));

/**
 * Fails unless the allow-lists by value of this text are exactly the copy above, the word `allowlist` stands only in
 * the headers that were read, and the rules of gitleaks itself are all on.
 */
function checkValueAllowLists(toml) {
  assert.deepEqual(valueAllowLists(toml), VALUE_ALLOW_LISTS);
  checkConfigShape(toml);
  // Every use of the word, in any case and any form: a header of a list by value, or of a list of a Nexus rule
  // (read by nexusSecretRules). So an inline `allowlists = [...]`, a quoted `[["allowlists"]]`, the old table
  // `[allowlist]` (for every rule) or a dotted key is one use too many, or a line that is not a header.
  const uses = toml.split('\n').filter((line) => /allowlist/i.test(line));
  assert.deepEqual(
    uses.filter((line) => line !== '[[allowlists]]' && line !== '  [[rules.allowlists]]'),
    [],
    'the word allowlist outside a header',
  );
  assert.equal(toml.split(/allowlist/i).length - 1, uses.length, 'the word allowlist twice in a line');
  assert.equal(uses.filter((line) => line === '[[allowlists]]').length, VALUE_ALLOW_LISTS.length);
  assert.equal(uses.filter((line) => line === '  [[rules.allowlists]]').length, RULE_ALLOW_LISTS);
  // [extend]: the rules of gitleaks itself, all of them (no disabledRules, no other file to extend).
  const settings = toml.split('\n').filter((line) => !/^\s*#/.test(line));
  const at = settings.indexOf('[extend]');
  assert.ok(at >= 0, 'no [extend] table');
  assert.deepEqual(settings.slice(at, at + 3), ['[extend]', 'useDefault = true', '']);
  assert.deepEqual(
    settings.filter((line, index) => index !== at && index !== at + 1 && /extend|useDefault|disabledRules/i.test(line)),
    [],
    'a second setting of [extend]',
  );
}

/**
 * The tables of .gitleaks.toml in their order, each with the sorted names of its settings: the title, [extend],
 * the seven lists by value, then the four Nexus rules with their own lists. A rule with one setting more (`path`,
 * `keywords`, `entropy`, `tags`) reads fewer files or fewer texts, and so does a list with one more.
 */
const VALUE_LIST = ['[[allowlists]]', ['condition', 'description', 'paths', 'regexes', 'targetRules']];
const CONFIG_SHAPE = [
  ['', ['title']],
  ['[extend]', ['useDefault']],
  ...VALUE_ALLOW_LISTS.map(() => VALUE_LIST),
  ['[[rules]]', ['description', 'entropy', 'id', 'keywords', 'regex', 'secretGroup']],
  ['[[rules]]', ['description', 'entropy', 'id', 'keywords', 'regex', 'secretGroup']],
  ['  [[rules.allowlists]]', ['description', 'paths']],
  ['[[rules]]', ['description', 'entropy', 'id', 'regex', 'secretGroup']],
  ['  [[rules.allowlists]]', ['description', 'paths']],
  ['[[rules]]', ['description', 'id', 'keywords', 'regex', 'secretGroup']],
  ['  [[rules.allowlists]]', ['description', 'paths']],
  ['  [[rules.allowlists]]', ['commits', 'description']],
  ['  [[rules.allowlists]]', ['condition', 'description', 'paths', 'regexTarget', 'regexes']],
];
/** The ids of the Nexus rules, in the order of the file. None is an id of gitleaks itself: those have no `nexus-`. */
const RULE_IDS = ['nexus-datoms-token', 'nexus-bearer-token', 'nexus-high-entropy-key', 'nexus-database-url-password'];
/** The last list of the database rule: the login of the throw-away database, as a whole line, in ci.yml only. */
const CI_DATABASE_LIST = [
  '  condition = "AND"',
  String.raw`  paths = ['''^\.github/workflows/ci\.yml$''']`,
  '  regexTarget = "line"',
  "  regexes = ['''postgres://postgres:p{1}ostgres@localhost:5432/''']",
];

/**
 * Review M4, L1, L2. Fails unless .gitleaks.toml is written in the plain form that the readers in this file read:
 *  - no `\u`, `\U` or `\x` anywhere, so no name and no value is spelled with character codes;
 *  - every line is a comment, a known header, a setting with a bare name, or a line of a list of texts;
 *  - the word `rules` stands only in the 4 `[[rules]]` headers, the headers of their lists and `targetRules`;
 *  - the tables, their order and the names of their settings are CONFIG_SHAPE;
 *  - the rule ids are RULE_IDS (a rule with the id of a gitleaks rule would replace that rule);
 *  - the list for the CI database is CI_DATABASE_LIST.
 */
function checkConfigShape(toml) {
  assert.doesNotMatch(toml, /\\[uUx]/, 'a character written as a code');
  const lines = toml.split('\n').filter((line) => line !== '' && !/^\s*#/.test(line));
  const header = /^(?:\[extend\]|\[\[rules\]\]|\[\[allowlists\]\]| {2}\[\[rules\.allowlists\]\])$/;
  const setting = /^(?: {2})?([A-Za-z]+) = \S.*$/;
  const listLine = /^(?: {2}){1,2}'''.*''',$|^(?: {2})?\]$/;
  const shape = [['', []]];
  for (const line of lines) {
    if (header.test(line)) shape.push([line, []]);
    else if (setting.test(line)) shape.at(-1)[1].push(setting.exec(line)[1]);
    else assert.match(line, listLine, 'a line that is no header, no plain setting and no line of a list');
  }
  assert.deepEqual(
    shape.map(([table, names]) => [table, names.sort()]),
    CONFIG_SHAPE,
  );
  const withRules = lines.filter((line) => /rules/i.test(line));
  assert.deepEqual(
    withRules.filter((line) => !header.test(line) && !/^targetRules = \["[\w-]+"\]$/.test(line)),
    [],
    'the word rules outside a header and targetRules',
  );
  assert.equal(withRules.filter((line) => line === '[[rules]]').length, RULE_IDS.length);
  assert.deepEqual(
    lines.filter((line) => /^\s*"?id\b/i.test(line)),
    RULE_IDS.map((id) => `id = "${id}"`),
  );
  for (const id of RULE_IDS) assert.match(id, /^nexus-/);
  const last = lines.lastIndexOf('  [[rules.allowlists]]');
  assert.deepEqual(lines.slice(last + 1).filter((line) => !/^ {2}description = /.test(line)), CI_DATABASE_LIST);
}

/** Review M2: no `.gitleaksignore` in the repository, at any depth: gitleaks reads one by itself. */
function checkNoIgnoreFile(files) {
  assert.deepEqual(
    files.filter((file) => /(^|\/)\.gitleaksignore$/i.test(file)),
    [],
    'a .gitleaksignore file',
  );
}

test('review M1: a new, wider or longer allow-list by value fails until the copy in this file says the same', () => {
  const toml = readFileSync(new URL('../../.gitleaks.toml', import.meta.url), 'utf8');
  checkValueAllowLists(toml);
  const change = (from, to) => {
    assert.equal(toml.split(from).length, 2, from);
    return toml.replace(from, () => to);
  };
  const refused = {
    // A list for every rule, every file and every value, at the end of the file and before the first rule.
    'a catch-all list at the end': `${toml}\n[[allowlists]]\ndescription = "everything"\nregexes = ['''.''']\n`,
    'a catch-all list before the rules': change('[extend]\n', "[[allowlists]]\ndescription = \"all\"\npaths = ['''.*''']\n\n[extend]\n"),
    'an indented list': `${toml}\n  [[allowlists]]\n  paths = ['''.*''']\n`,
    'the old table for every rule': `${toml}\n[allowlist]\npaths = ['''.*''']\n`,
    // A value that matches more than the one made-up text.
    'a widened value': change("'''^qa-placeholder-key-0123456789$'''", "'''^qa-placeholder-key-.*$'''"),
    'a value without its end': change("'''^abc123456789$'''", "'''^abc123456789'''"),
    // One value more, or one file more, in a list that is there.
    'an extra value': change("regexes = ['''^abc123456789$''']", "regexes = ['''^abc123456789$''', '''^another-value$''']"),
    'an extra file': change(
      "paths = ['''^apps/web/test/map-config-qa\\.test\\.tsx$''']",
      "paths = ['''^apps/web/test/map-config-qa\\.test\\.tsx$''', '''^apps/web/src/config\\.ts$''']",
    ),
    'a file pattern': change("'''^infra/modules/keyVault\\.bicep$'''", "'''^infra/modules/.*\\.bicep$'''"),
    // The rule, the condition, or a setting that changes what the list compares.
    'another rule': change('targetRules = ["jwt"]', 'targetRules = ["jwt", "generic-api-key"]'),
    'no rule': change('targetRules = ["jwt"]\n', ''),
    'OR for AND': change('targetRules = ["jwt"]\ncondition = "AND"', 'targetRules = ["jwt"]\ncondition = "OR"'),
    'no condition': change('targetRules = ["jwt"]\ncondition = "AND"\n', 'targetRules = ["jwt"]\n'),
    'the whole line as the target': change('targetRules = ["jwt"]\n', 'targetRules = ["jwt"]\nregexTarget = "line"\n'),
    'a list removed': change('targetRules = ["jwt"]', 'targetRules = ["jwt"]').replace(/\[\[allowlists\]\]\n[^]*?\n\n/, ''),
  };
  for (const [name, text] of Object.entries(refused)) {
    assert.notEqual(text, toml, name);
    assert.throws(() => checkValueAllowLists(text), assert.AssertionError, name);
  }
});

test('P1-GITLEAKS-PIN: the word allowlist, the [extend] table, the flags of the scans and the daily gate are pinned', () => {
  const read = (file) => readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
  const [toml, ci, weekly] = ['.gitleaks.toml', '.github/workflows/ci.yml', '.github/workflows/weekly-scan.yml'].map(read);
  checkValueAllowLists(toml);
  checkSecretScans(ci, weekly);
  checkDailyGate(weekly);
  /** One change of a text: `from` must be there `times` times, and every one becomes `to`. */
  const change = (text, from, to, times = 1) => {
    assert.equal(text.split(from).length - 1, times, from);
    return text.replaceAll(from, () => to);
  };
  // The changed text is made first, outside assert.throws (review M1): a `from` that is no longer in the file
  // stops the test here, and cannot count as "refused".
  const refuses = (check, cases) => {
    for (const [name, run] of Object.entries(cases)) {
      const changed = run();
      assert.throws(() => check(changed), assert.AssertionError, name);
    }
  };

  // The word allowlist: every form that the reader of the headers would not see.
  refuses(checkValueAllowLists, {
    'an inline list for every rule': () => change(toml, '[extend]\n', "allowlists = [{ regexes = ['''.'''] }]\n\n[extend]\n"),
    'a quoted header': () => `${toml}\n[["allowlists"]]\nregexes = ['''.''']\n`,
    'the old table': () => `${toml}\n[allowlist]\npaths = ['''.*''']\n`,
    'the old table, quoted and in capitals': () => `${toml}\n["Allowlist"]\npaths = ['''.*''']\n`,
    'a dotted key': () => `${toml}\nallowlist.paths = ['''.*''']\n`,
    'an inline list in a rule': () =>
      change(toml, 'id = "nexus-bearer-token"\n', "id = \"nexus-bearer-token\"\nallowlists = [{ regexes = ['''.'''] }]\n"),
    'one more list of a Nexus rule': () => `${toml}\n  [[rules.allowlists]]\n  regexes = ['''.''']\n`,
    'a header with a comment behind it': () => `${toml}\n[[allowlists]] # all\nregexes = ['''.''']\n`,
  });
  // [extend]: a rule of gitleaks switched off, all of them switched off, or another base.
  refuses(checkValueAllowLists, {
    'a rule switched off': () => change(toml, 'useDefault = true\n', 'useDefault = true\ndisabledRules = ["jwt"]\n'),
    'a rule switched off, as a dotted key': () => `${toml}\nextend.disabledRules = ["generic-api-key"]\n`,
    'the rules of gitleaks off': () => change(toml, 'useDefault = true\n', 'useDefault = false\n'),
    'no [extend]': () => change(toml, '[extend]\nuseDefault = true\n', ''),
    'another file as the base': () => change(toml, 'useDefault = true\n', 'useDefault = true\npath = "other.toml"\n'),
    'a second table': () => `${toml}\n[extend]\ndisabledRules = ["jwt"]\n`,
  });

  // The three calls: each one without the flag, and each one narrowed.
  const flag = ' --ignore-gitleaks-allow';
  const history = 'git --config /repo/.gitleaks.toml --verbose --redact --ignore-gitleaks-allow';
  const files = 'dir --config /repo/.gitleaks.toml --verbose --redact --ignore-gitleaks-allow';
  refuses(([a, b]) => checkSecretScans(a, b), {
    'ci.yml, the history, hears gitleaks:allow': () => [change(ci, history, history.replace(flag, '')), weekly],
    'ci.yml, the files, hear gitleaks:allow': () => [change(ci, files, files.replace(flag, '')), weekly],
    'weekly-scan.yml hears gitleaks:allow': () => [ci, change(weekly, history, history.replace(flag, ''))],
    'the flag only in a comment': () => [change(ci, files, `${files.replace(flag, '')} # --ignore-gitleaks-allow`), weekly],
    // With the blank behind it: the two calls, not the comment above the job.
    'the value in the log': () => [change(ci, '--verbose --redact ', '--verbose ', 2), weekly],
    'every branch becomes one': () => [ci, change(weekly, '--full-history --all', '--full-history HEAD')],
    'a finding that does not fail': () => [change(ci, ' --exit-code 1 .\n', ' --exit-code 0 .\n'), weekly],
    'a third call outside the job': () => [ci, `${weekly}\n  other:\n    steps:\n      - run: docker run x/gitleaks:v8 git --log-opts HEAD\n`],
    'the scan of every branch on one schedule only': () => [
      ci,
      change(weekly, '  secrets:\n    runs-on: ubuntu-latest\n', "  secrets:\n    if: ${{ github.event.schedule == '47 2 * * *' }}\n    runs-on: ubuntu-latest\n"),
    ],
  });

  // Review M3: the three steps and their jobs are exact copies. Each case changes nothing else.
  const image = /zricethezav\/gitleaks:v[\d.]+@sha256:[0-9a-f]{64}\n/.exec(ci)[0];
  const filesStep = '      - name: Secret scan of the checked-out files (gitleaks)\n';
  const historyStep = '      - name: Secret scan of the whole history (gitleaks)\n';
  const weeklyStep = '      - name: Secret scan of every branch and tag (gitleaks)\n';
  const everyRef = '--log-opts "--full-history --all" /repo\n';
  refuses(([a, b]) => checkSecretScans(a, b), {
    'a global flag that hides the findings': () => [change(ci, `${image}          dir `, `${image}          dir --log-level fatal `), weekly],
    'one more folder in the container': () => [change(ci, '--workdir /repo\n          zricethezav', '--workdir /repo --volume "$HOME:/home:ro"\n          zricethezav'), weekly],
    'a pipe behind the call': () => [change(ci, ' --exit-code 1 .\n', ' --exit-code 1 . | cat\n'), weekly],
    'a pipe behind the weekly call': () => [ci, change(weekly, everyRef, '--log-opts "--full-history --all" /repo | cat\n')],
    'a step that may fail': () => [change(ci, filesStep, `${filesStep}        continue-on-error: true\n`), weekly],
    'a step that is skipped': () => [change(ci, historyStep, `${historyStep}        if: ${'$'}{{ github.event_name == 'push' }}\n`), weekly],
    'the weekly step is skipped': () => [ci, change(weekly, weeklyStep, `${weeklyStep}        if: false\n`)],
    'the job of ci.yml is skipped': () => [
      change(ci, '  secrets:\n    runs-on: ubuntu-latest\n', '  secrets:\n    if: github.event_name == \'push\'\n    runs-on: ubuntu-latest\n'),
      weekly,
    ],
    'the job may fail': () => [change(ci, '  secrets:\n    runs-on: ubuntu-latest\n', '  secrets:\n    continue-on-error: true\n    runs-on: ubuntu-latest\n'), weekly],
    'a step without pipefail': () => [change(ci, `${filesStep}        shell: bash\n`, filesStep), weekly],
    'the weekly step without pipefail': () => [ci, change(weekly, `${weeklyStep}        shell: bash\n`, weeklyStep)],
    'another shell': () => [change(ci, `${filesStep}        shell: bash\n`, `${filesStep}        shell: sh\n`), weekly],
    'a default shell for the file': () => [`defaults:\n  run:\n    shell: sh\n${ci}`, weekly],
    'a setting of the step from outside': () => [change(ci, filesStep, `${filesStep}        env:\n          GITLEAKS_CONFIG: /tmp/other.toml\n`), weekly],
    'a line of the command made a comment': () => [change(ci, '          --log-opts "--full-history HEAD" /repo\n', '          # --log-opts "--full-history HEAD" /repo\n'), weekly],
    'a step before the scan': () => [change(ci, historyStep, `      - run: rm -f .gitleaks.toml\n${historyStep}`), weekly],
    'a shallow checkout': () => [ci, change(weekly, '          fetch-depth: 0\n          persist-credentials: false\n      - name: Secret scan of every', '          fetch-depth: 1\n          persist-credentials: false\n      - name: Secret scan of every')],
    'another image': () => [change(ci, image, `${image.trim().replace('zricethezav', 'someone')}\n`, 2), weekly],
    // Review M2: what lets a file, an old list or a size decide what is read.
    'an ignore file by its path': () => [change(ci, ' --exit-code 1 .\n', ' --exit-code 1 --gitleaks-ignore-path /repo/docs .\n'), weekly],
    'an ignore file, short form': () => [ci, change(weekly, `--exit-code 1\n          ${everyRef}`, `--exit-code 1 -i /repo/docs\n          ${everyRef}`)],
    'a baseline': () => [change(ci, ' --exit-code 1 .\n', ' --exit-code 1 --baseline-path /repo/known.json .\n'), weekly],
    'a baseline, short form': () => [change(ci, ' --exit-code 1 .\n', ' --exit-code 1 -b /repo/known.json .\n'), weekly],
    'large files skipped': () => [ci, change(weekly, `--exit-code 1\n          ${everyRef}`, `--exit-code 1 --max-target-megabytes 1\n          ${everyRef}`)],
  });
  checkNoIgnoreFile(['.gitleaks.toml', 'docs/.gitleaks.md', 'apps/web/gitleaksignore.ts']);
  refuses(checkNoIgnoreFile, {
    'an ignore file at the root': () => ['.gitleaks.toml', '.gitleaksignore'],
    'an ignore file in a folder': () => ['apps/api/test/.gitleaksignore'],
    'an ignore file in capitals': () => ['docs/.GitleaksIgnore'],
  });

  // Review M4: character codes, the word rules, and a rule that replaces one of gitleaks.
  const bearer = 'id = "nexus-bearer-token"\n';
  refuses(checkValueAllowLists, {
    'a header spelled with a code': () => `${toml}\n[["\\u0061llowlists"]]\nregexes = ['''.''']\n`,
    'a setting spelled with a code': () => change(toml, bearer, `${bearer}"p\\u0061th" = '''^apps/'''\n`),
    'a long code': () => `${toml}\n"\\U00000061llowlist" = { paths = ['''.*'''] }\n`,
    'a code in a value': () => change(toml, "'''^abc123456789$'''", "'''^\\x61bc123456789$'''"),
    'a fifth rule': () => `${toml}\n[[rules]]\nid = "nexus-other"\nregex = '''x'''\n`,
    'a rule with the id of a gitleaks rule': () => `${toml}\n[[rules]]\nid = "generic-api-key"\nregex = '''never-matches'''\n`,
    'a Nexus rule renamed to a gitleaks rule': () => change(toml, 'id = "nexus-high-entropy-key"', 'id = "jwt"'),
    'a rule header with blanks': () => `${toml}\n[[ rules ]]\nid = "jwt"\nregex = '''never-matches'''\n`,
    'a quoted rule header': () => `${toml}\n[["rules"]]\nid = "jwt"\nregex = '''never-matches'''\n`,
    'a rule header with a comment behind it': () => `${toml}\n[[rules]] # more\nid = "jwt"\nregex = '''never-matches'''\n`,
    'rules as an inline list': () => change(toml, '[extend]\n', "rules = [{ id = \"jwt\", regex = '''never-matches''' }]\n\n[extend]\n"),
    'a rule removed': () => change(toml, `[[rules]]\n${bearer}`, bearer),
    'a second id in a rule': () => change(toml, bearer, `${bearer}  id = "jwt"\n`),
    'a table that is not known': () => `${toml}\n[other]\nx = 1\n`,
  });
  // Review L1: one setting more in a Nexus rule or in one of its lists, in any spelling.
  refuses(checkValueAllowLists, {
    'a rule that reads only some files': () => change(toml, bearer, `${bearer}path = '''^docs/'''\n`),
    'a rule with keywords it had not': () => change(toml, 'id = "nexus-high-entropy-key"\n', 'id = "nexus-high-entropy-key"\nkeywords = ["never-there"]\n'),
    'a rule with an entropy it had not': () => change(toml, 'id = "nexus-database-url-password"\n', 'id = "nexus-database-url-password"\nentropy = 7.9\n'),
    'a quoted setting': () => change(toml, bearer, `${bearer}"path" = '''^docs/'''\n`),
    'a dotted setting': () => change(toml, bearer, `${bearer}allow.path = '''^docs/'''\n`),
    'a setting of a rule lost': () => change(toml, 'secretGroup = 1\nentropy = 3.5\n', 'entropy = 3.5\n'),
    'a list of a rule with texts too': () =>
      change(toml, '  description = "A made-up token in one API test"\n', "  description = \"A made-up token in one API test\"\n  regexes = ['''.''']\n"),
    'a title that is a table': () => change(toml, 'title = "Nexus secret scan"\n', 'title = "Nexus secret scan"\nallow = 1\n'),
  });
  // Review L2: the login of the CI database is allowed as a line of ci.yml, and of no other file.
  const ciOnly = String.raw`  paths = ['''^\.github/workflows/ci\.yml$''']` + '\n';
  refuses(checkValueAllowLists, {
    'the line in every file again': () => change(toml, `  condition = "AND"\n${ciOnly}`, ''),
    'the line or the file': () => change(toml, `  condition = "AND"\n${ciOnly}`, `  condition = "OR"\n${ciOnly}`),
    'no condition (either is enough)': () => change(toml, `  condition = "AND"\n${ciOnly}`, ciOnly),
    'every workflow': () => change(toml, ciOnly, String.raw`  paths = ['''^\.github/workflows/.*$''']` + '\n'),
    'one more file': () => change(toml, ciOnly, String.raw`  paths = ['''^\.github/workflows/ci\.yml$''', '''^apps/api/src/config/env\.ts$''']` + '\n'),
    'any password': () => change(toml, ':p{1}ostgres@localhost:5432/', ':.*@localhost:5432/'),
    'a list behind it': () => `${toml}\n  [[rules.allowlists]]\n  description = "more"\n  paths = ['''^docs/x$''']\n`,
  });

  // The daily schedule starts the job secrets and nothing else.
  const daily = " github.event.schedule != '47 2 * * *'";
  refuses(checkDailyGate, {
    'audit every day': () => change(weekly, `    if: \${{${daily} }}\n`, ''),
    'records every day': () => change(weekly, ` &&${daily} }}`, ' }}'),
    'audit gated on another schedule': () => change(weekly, `    if: \${{${daily} }}`, "    if: ${{ github.event.schedule != '47 3 * * *' }}"),
    'images without records': () => change(weekly, '    needs: records\n', ''),
    'images whatever records found': () => change(weekly, "    if: ${{ needs.records.outputs.found == 'true' }}\n", ''),
    'the daily schedule at another time': () => change(weekly, "    - cron: '47 2 * * *'", "    - cron: '47 4 * * *'"),
    'a third schedule': () => change(weekly, "    - cron: '47 2 * * *'\n", "    - cron: '47 2 * * *'\n    - cron: '5 5 * * *'\n"),
    'a fifth job': () => `${weekly}\n  extra:\n    runs-on: ubuntu-latest\n`,
  });
});

test('review L2: every checkout of every workflow leaves no credential behind', () => {
  const folder = new URL('../../.github/workflows/', import.meta.url);
  let checkouts = 0;
  for (const file of readdirSync(folder)) {
    const text = readFileSync(new URL(file, folder), 'utf8');
    // A step is the text from one `      - ` to the next.
    const steps = text.split(/^ {6}- /m).slice(1).filter((step) => /^\s*uses: actions\/checkout@/m.test(step));
    assert.equal(steps.length, text.split('actions/checkout@').length - 1, `${file}: a checkout that was not read`);
    for (const step of steps) {
      checkouts += 1;
      assert.match(step, /^ {8}with:\n(?: {10}.*\n)*? {10}persist-credentials: false$/m, `${file}: ${step.split('\n')[0]}`);
    }
  }
  assert.ok(checkouts >= 16, `${checkouts} checkouts read`);
  // The reader itself: a checkout without the setting, and one that sets it to true, are refused.
  const bad = ['uses: actions/checkout@abc # v4\n      ', 'uses: actions/checkout@abc\n        with:\n          persist-credentials: true\n'];
  for (const step of bad) {
    assert.doesNotMatch(step, /^ {8}with:\n(?: {10}.*\n)*? {10}persist-credentials: false$/m);
  }
});

test('L5, M1: the Nexus secret rules pass on every tracked file, and the allow-list is narrow', () => {
  const { rules, findings } = nexusSecretRules();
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

  // The allow-lists by value: exactly the ones copied above, wherever they are in the file.
  checkValueAllowLists(readFileSync(new URL('../../.gitleaks.toml', import.meta.url), 'utf8'));

  const root = new URL('../../', import.meta.url);
  const files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0');
  checkNoIgnoreFile(files);
  const found = [];
  for (const file of files.filter(Boolean)) {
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
  const toml = readFileSync(new URL('.gitleaks.toml', root), 'utf8');
  const commits = [...toml.matchAll(/^\s*commits = \[(.*)\]$/gm)].flatMap((m) => m[1].split(',').map((c) => c.trim()));
  assert.deepEqual(commits, ['"5d67cd8ba129cf19ff71218776a2b40907563eee"']);
  const withPassword = ['postgresql://someone', 'made-up-value@db.example.com/nexus'].join(':');
  assert.deepEqual(findings('db/test/entra-url-cases.json', `"url": "${withPassword}"`), ['nexus-database-url-password']);
  assert.deepEqual(findings('db/test/entra-url-cases.json', '"url": "postgresql://someone:<password>@db.example.com/nexus"'), []);

  // M1: the three lines of ci.yml with the login of the throw-away database (the ci job, its schema check, and the
  // test jobs) are allowed as whole lines...
  const ci = readFileSync(new URL('.github/workflows/ci.yml', root), 'utf8').split('\n');
  const database = { regexTarget: 'line' };
  const login = ci.filter((line) => line.includes('postgres://postgres:'));
  assert.equal(login.length, 3);
  assert.match(ci[49], /TEST_DATABASE_ADMIN_URL: postgres:/);
  assert.match(ci[67], /DATABASE_ADMIN_URL: postgres:/);
  assert.match(ci[118], /TEST_DATABASE_ADMIN_URL: postgres:/);
  const dbRule = rules.find((r) => r.id === 'nexus-database-url-password');
  assert.equal(dbRule.allow.find((a) => a.regexes.length > 0).target, database.regexTarget);
  for (const line of login) {
    assert.match(line, dbRule.regex);
    assert.deepEqual(findings('.github/workflows/ci.yml', line), []);
  }
  // ...of ci.yml only (review L2): the same line in another workflow, in the code or in a test is a finding.
  for (const file of ['.github/workflows/e2e.yml', '.github/workflows/ci.yml.txt', 'apps/api/src/config/env.ts', 'docs/ci.yml']) {
    assert.deepEqual(findings(file, login[0]), ['nexus-database-url-password'], file);
  }
  assert.deepEqual(dbRule.allow.filter((a) => a.both).map((a) => a.paths.map((p) => p.source)), [
    [String.raw`^\.github\/workflows\/ci\.yml$`],
  ]);
  // ...and nothing else is: another password, another host, another port, another file.
  const word = ['made', 'up', 'word'].join('-');
  // Put together here, so that this file holds no such address itself.
  const ciLogin = ['postgres://postgres', 'postgres@localhost'].join(':');
  const refused = [
    `DATABASE_URL: postgres://nexus_api:${word}@psql-nexus-prod.example:5432/nexus`,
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

  const weekly = readFileSync(new URL('../../.github/workflows/weekly-scan.yml', import.meta.url), 'utf8');
  // The only job that signs in uses `scan`, never the identity that can release.
  assert.deepEqual(
    [...weekly.matchAll(/^ {4}environment: (\S+)$/gm)].map((m) => m[1]),
    ['scan'],
  );
  const records = weekly.slice(weekly.indexOf('\n  records:\n'), weekly.indexOf('\n  images:\n'));
  assert.ok(records.includes('release-checks.mjs environment scan'));
  assert.ok(!records.includes('id-token'));
  const images = weekly.slice(weekly.indexOf('\n  images:\n'));
  assert.match(images, /needs: records\n\s+if: \$\{\{ needs\.records\.outputs\.found == 'true' \}\}/);
});
