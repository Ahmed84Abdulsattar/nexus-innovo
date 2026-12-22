// The checks around a release (S0-03; security review H1, M1, M3, M5, L2). Used by the workflows only.
//
//   environment <dev|prod|scan>  is the GitHub environment protected as release.md section 2 says?
//   dev-commit                deploy-dev: started from main, commit on main, CI passed
//   prod-run                  deploy-prod: the dev run is real; prints what the approver must know
//   web-info <folder>         build-web: writes down which addresses the web app was built with
//   web <folder> <template>   release: is the web app built for exactly this environment?
//   images <folder>           release to dev: are the image files the ones that were scanned?
//   sources <release.json>    release to prod: the images of the dev release, one "<app> <image>" per line
//   direction                 release: an older commit never runs its migrations
//   released <folder>...      weekly scan: the images of the release records, in the registry to scan
//
// Every check stops the workflow when an answer is missing or unexpected. No secret is read or printed.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { argv, env, exit } from 'node:process';
import { pathToFileURL } from 'node:url';
import { fillConfig } from './fill-web-config.mjs';
import { APPS, assertImage, names } from './release.mjs';

export class CheckError extends Error {}

const SHA = /^[0-9a-f]{40}$/;
/** The tag release.yml gives an image: <commit>-<run>-<attempt>. */
const TAG = /^([0-9a-f]{40})-[0-9]+-[0-9]+$/;
const GUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const DATABASE = /^[A-Za-z0-9_-]{0,63}$/;

function need(ok, message) {
  if (!ok) throw new CheckError(message);
}

export function createChecks({ gh, az, variables, log }) {
  const repository = variables.GITHUB_REPOSITORY;
  const api = (path) => gh(`repos/${repository}/${path}`);

  function environment(name) {
    // dev and prod release; scan only reads the dev registry for the weekly scan. Nothing else exists.
    need(['dev', 'prod', 'scan'].includes(name), 'the environment must be dev, prod or scan');
    let found;
    try {
      found = api(`environments/${name}`);
    } catch {
      // GitHub creates a missing environment by itself when a job names it, without any protection.
      throw new CheckError(`the GitHub environment ${name} does not exist or cannot be read`);
    }
    const policy = found.deployment_branch_policy;
    need(
      policy?.custom_branch_policies === true && policy.protected_branches === false,
      `${name}: "Deployment branches and tags" must be "Selected branches and tags"`,
    );
    const allowed = api(`environments/${name}/deployment-branch-policies`);
    const [only] = allowed.branch_policies ?? [];
    need(
      allowed.total_count === 1 && only?.name === 'main' && only.type === 'branch',
      `${name}: exactly one rule is allowed, the branch main`,
    );
    if (name === 'prod') {
      const rule = (found.protection_rules ?? []).find((r) => r.type === 'required_reviewers');
      need((rule?.reviewers ?? []).length > 0, 'prod: there are no required reviewers');
      need(rule.prevent_self_review === true, 'prod: "Prevent self-review" is off');
      need(found.can_admins_bypass === false, 'prod: administrators can bypass the approval');
    }
    log(`GitHub environment ${name}: protected`);
  }

  const startedFromMain = () =>
    need(variables.GITHUB_REF === 'refs/heads/main', 'start this workflow from the branch main');

  /** By commit, never by the name "main": a tag can have that name too. */
  function onMain(sha) {
    need(SHA.test(sha ?? ''), 'the commit is not a full commit id');
    const main = api('git/ref/heads/main').object.sha;
    need(SHA.test(main), 'the branch main cannot be read');
    if (sha === main) return;
    const { status } = api(`compare/${sha}...${main}?per_page=1`);
    need(['ahead', 'identical'].includes(status), 'the commit is not on the branch main');
  }

  /** CI of the push to main. A pull request run, a fork or a failed run does not count. */
  function passedCi(sha) {
    const { workflow_runs: runs = [] } = api(
      `actions/workflows/ci.yml/runs?head_sha=${sha}&event=push&branch=main&status=success&per_page=100`,
    );
    const passed = runs.some(
      (run) =>
        run.event === 'push' &&
        run.head_sha === sha &&
        run.head_branch === 'main' &&
        run.conclusion === 'success' &&
        run.head_repository?.full_name === repository,
    );
    need(passed, 'ci.yml has not passed for this commit after its push to main');
  }

  function devCommit() {
    startedFromMain();
    onMain(variables.GITHUB_SHA);
    passedCi(variables.GITHUB_SHA);
    log(`commit ${variables.GITHUB_SHA}: on main, CI passed`);
  }

  /** Returns the commit of the dev run and the summary for the person who approves. */
  function prodRun() {
    startedFromMain();
    const id = variables.DEV_RUN_ID ?? '';
    need(/^[0-9]{1,20}$/.test(id), 'dev_run_id must be a number');
    const confirm = variables.CONFIRM_DATABASE ?? '';
    need(DATABASE.test(confirm), 'confirm_database must be the plain name of the database');
    const run = api(`actions/runs/${id}`);
    need(
      (run.path ?? '').split('@')[0] === '.github/workflows/deploy-dev.yml',
      'that run is not a run of deploy-dev.yml',
    );
    need(run.event === 'workflow_dispatch', 'that run was not started by hand');
    need(run.head_repository?.full_name === repository, 'that run comes from another repository');
    need(run.head_branch === 'main', 'that run did not use the branch main');
    need(run.status === 'completed' && run.conclusion === 'success', 'that run did not succeed');
    onMain(run.head_sha);
    passedCi(run.head_sha);
    const skip = variables.SKIP_MIGRATIONS === 'true';
    const actor = String(variables.GITHUB_ACTOR ?? '').replace(/[^A-Za-z0-9[\]-]/g, '');
    const summary = [
      '## Read this before you approve',
      '',
      '| | |',
      '|---|---|',
      `| Commit | \`${run.head_sha}\` |`,
      `| dev_run_id (tested in dev by this run) | ${id} |`,
      `| Started by | ${actor} |`,
      `| skip_migrations | ${skip ? '**YES: this is a way back**' : 'no: pending migrations run'} |`,
      `| confirm_database | ${confirm === '' ? 'empty (normal)' : `**${confirm}: this database gets its first marker**`} |`,
      `| push_only | ${variables.PUSH_ONLY === 'true' ? 'YES: images only' : 'no'} |`,
      '',
    ].join('\n');
    return { sha: run.head_sha, summary };
  }

  /**
   * An older commit on a newer database must not run its own migrate image: it does not know the newer
   * migrations. The migrate job keeps the image of the newest migration that was ever started here, so it
   * tells how new the database may be, also after a release that stopped half-way.
   */
  function direction() {
    const { ENVIRONMENT: environmentName, REGISTRY_NAME: registry, SHA: sha } = variables;
    need(SHA.test(sha ?? ''), 'the commit is not a full commit id');
    const skip = variables.SKIP_MIGRATIONS === 'true';
    const { group, job } = names(environmentName);
    const image = az([
      ...['containerapp', 'job', 'show', '--resource-group', group, '--name', job],
      ...['--query', 'properties.template.containers[0].image', '--output', 'tsv'],
    ]).trim();
    const pinned = `${registry}.azurecr.io/nexus-migrate@`;
    need(
      image.startsWith(pinned),
      'the migrate job has no Nexus image: do the first deploy (release.md section 3)',
    );
    const tags = JSON.parse(
      az([
        ...['acr', 'repository', 'show', '--name', registry],
        ...['--image', `nexus-migrate@${image.slice(pinned.length)}`],
        ...['--query', 'tags', '--output', 'json'],
      ]) || 'null',
    );
    const commits = (tags ?? []).map((tag) => TAG.exec(tag)?.[1]).filter(Boolean);
    need(commits.length > 0, 'nobody can tell which commit migrated this database last');
    const states = commits.map((from) =>
      from === sha ? 'identical' : api(`compare/${from}...${sha}?per_page=1`).status,
    );
    if (!states.includes('identical')) {
      if (states.includes('ahead')) {
        need(!skip, 'this commit is NEWER than the database: its migrations must not be skipped');
      } else {
        need(states.includes('behind'), 'this commit is not in one line with the one in use');
        need(skip, 'this commit is OLDER than the database: a way back needs skip_migrations');
      }
    }
    log(skip ? 'way back: migrations are skipped' : 'forward: pending migrations run');
  }

  return { environment, devCommit, prodRun, direction };
}

/** What a web build was made for. All values are public: they end up in the browser. */
export function webInfo(variables) {
  const info = {
    apiOrigin: variables.API_ORIGIN,
    signInOrigin: variables.SIGN_IN_ORIGIN,
    tenantId: variables.ENTRA_TENANT_ID,
    clientId: variables.ENTRA_WEB_CLIENT_ID,
    apiScope: variables.ENTRA_API_SCOPE,
  };
  need(/^https:\/\/[a-z0-9.-]+$/.test(info.apiOrigin ?? ''), 'API_ORIGIN must be a https origin');
  need(info.signInOrigin, 'SIGN_IN_ORIGIN is missing');
  need(GUID.test(info.tenantId ?? ''), 'ENTRA_TENANT_ID must be an id in small letters');
  need(GUID.test(info.clientId ?? ''), 'ENTRA_WEB_CLIENT_ID must be an id in small letters');
  need(
    /^api:\/\/[A-Za-z0-9._/-]+$/.test(info.apiScope ?? ''),
    'ENTRA_API_SCOPE must start with api://',
  );
  return info;
}

/**
 * Compares the web app with the variables of the protected environment. The header file must be, byte for
 * byte, the template of the same commit filled with these addresses, and the code must hold the API origin.
 */
export function checkWeb(folder, template, variables) {
  const expected = webInfo(variables);
  const built = JSON.parse(readFileSync(join(folder, 'build.json'), 'utf8'));
  for (const [key, value] of Object.entries(expected)) {
    need(built[key] === value, `the web app was built with another ${key} than this environment has`);
  }
  const site = join(folder, 'site');
  need(
    readFileSync(join(site, 'staticwebapp.config.json'), 'utf8') ===
      fillConfig(readFileSync(template, 'utf8'), expected),
    'the header file of the web app is not the one of this environment',
  );
  // The one page that may be shown in a frame (L8) must stay empty: a script there would run in a frame of
  // Nexus with the answer of the sign-in in its address.
  let redirectPage;
  try {
    redirectPage = readFileSync(join(site, 'auth-redirect.html'), 'utf8');
  } catch {
    throw new CheckError('the web app has no auth-redirect.html');
  }
  need(!/<script/i.test(redirectPage), 'auth-redirect.html holds a script');
  const assets = join(site, 'assets');
  const holdsOrigin = (file) =>
    file.endsWith('.js') && readFileSync(join(assets, file), 'utf8').includes(expected.apiOrigin);
  need(
    readdirSync(assets).some(holdsOrigin),
    'the code of the web app does not hold the API address of this environment',
  );
}

/** Each image file has the checksum its build job wrote down, and holds one image with the expected tag. */
export function checkImages(folder, variables) {
  need(SHA.test(variables.SHA ?? ''), 'the commit is not a full commit id');
  const sums = JSON.parse(variables.IMAGE_SUMS || '{}');
  for (const app of APPS) {
    const cwd = join(folder, app);
    const file = `${app}.tar`;
    const found = readdirSync(cwd);
    need(found.length === 1 && found[0] === file, `${app}: expected exactly one file, ${file}`);
    const sum = createHash('sha256')
      .update(readFileSync(join(cwd, file)))
      .digest('hex');
    need(sum === sums[app], `${app}: the image file is not the one that was scanned`);
    const tar = (args) => execFileSync('tar', args, { cwd, encoding: 'utf8', maxBuffer: 2 ** 24 });
    const tag = `nexus-${app}:${variables.SHA}`;
    const entries = tar(['-tf', file]).split(/\r?\n/);
    const read = (name) => {
      need(entries.filter((e) => e === name).length === 1, `${app}: ${name} must be there once`);
      return JSON.parse(tar(['-xOf', file, name]));
    };
    const manifest = read('manifest.json');
    need(
      manifest.length === 1 &&
        manifest[0].RepoTags?.length === 1 &&
        manifest[0].RepoTags[0] === tag,
      `${app}: the file must hold one image with the tag ${tag}`,
    );
    // Newer Docker versions load by this second list.
    if (entries.includes('index.json')) {
      const { manifests } = read('index.json');
      const name = manifests[0]?.annotations?.['io.containerd.image.name'];
      need(
        manifests.length === 1 && (name === undefined || name === `docker.io/library/${tag}`),
        `${app}: the image list holds another name or more than one image`,
      );
    }
  }
}

/** The images that ran in dev, only from the one registry that the prod environment names. */
export function devImages(text, variables) {
  const release = JSON.parse(text);
  need(
    SHA.test(variables.SHA ?? '') && release.sha === variables.SHA,
    'release.json belongs to another commit',
  );
  return APPS.map((app) => [
    app,
    assertImage(app, release.images?.[app], variables.SOURCE_REGISTRY_NAME),
  ]);
}

/**
 * The images to scan every week (L11): those of the newest release record of dev and of prod. Prod runs the
 * very digests that ran in dev, so all of them are read from one registry, the one of dev. A record is
 * release.json, written by release.yml. Returns each image once, as [app, image].
 */
export function releasedImages(texts, registry) {
  need(texts.length > 0, 'there is no release record');
  const found = new Map();
  for (const text of texts) {
    const { images } = JSON.parse(text);
    for (const app of APPS) {
      const image = String(images?.[app] ?? '');
      const match = /^(crnexus[a-z0-9]{1,40})\.azurecr\.io\/nexus-([a-z]+)@(sha256:[0-9a-f]{64})$/.exec(image);
      need(match?.[2] === app, `a release record holds no valid ${app} image`);
      const here = assertImage(app, `${registry}.azurecr.io/nexus-${app}@${match[3]}`, registry);
      found.set(here, [app, here]);
    }
  }
  return [...found.values()];
}

if (import.meta.url === pathToFileURL(argv[1] ?? '').href) {
  const run = (command) => (args) =>
    execFileSync(command, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'inherit'],
      maxBuffer: 2 ** 26,
    });
  const ghCli = run('gh');
  const checks = createChecks({
    gh: (path) => JSON.parse(ghCli(['api', path])),
    az: run('az'),
    variables: env,
    log: (line) => console.log(line),
  });
  const [command, first, second] = argv.slice(2);
  try {
    if (command === 'environment') checks.environment(first);
    else if (command === 'dev-commit') checks.devCommit();
    else if (command === 'prod-run') {
      const { sha, summary } = checks.prodRun();
      appendFileSync(env.GITHUB_OUTPUT, `sha=${sha}\n`);
      appendFileSync(env.GITHUB_STEP_SUMMARY, summary);
    } else if (command === 'web-info') {
      writeFileSync(join(first, 'build.json'), JSON.stringify(webInfo(env)));
    } else if (command === 'web') {
      checkWeb(first, second, env);
      console.log('web app: built for this environment');
    } else if (command === 'images') {
      checkImages(first, env);
      console.log('image files: the ones that were scanned');
    } else if (command === 'sources') {
      for (const pair of devImages(readFileSync(first, 'utf8'), env)) console.log(pair.join(' '));
    } else if (command === 'released') {
      const records = argv.slice(3).map((folder) => readFileSync(join(folder, 'release.json'), 'utf8'));
      for (const pair of releasedImages(records, env.REGISTRY_NAME)) console.log(pair.join(' '));
    } else if (command === 'direction') checks.direction();
    else throw new CheckError('unknown command');
  } catch (error) {
    // A failed call has its own text on stderr already.
    const failedCall = error instanceof Error && 'status' in error;
    console.error(`::error::${failedCall ? 'a call to GitHub, Azure or tar failed' : error.message}`);
    exit(1);
  }
}
