// node --test infra/scripts/*.test.mjs    (no GitHub, no Azure, no Docker)
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fillConfig } from './fill-web-config.mjs';
import { checkImages, checkWeb, createChecks, devImages, webInfo } from './release-checks.mjs';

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
    const literal = /^\s+(mcr\.microsoft\.com|aquasec)\/\S+@sha256:[0-9a-f]{64}$/gm;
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
