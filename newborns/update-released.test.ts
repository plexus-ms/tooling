// A repo takes a version with the plx it pins, which is the plx of the version
// it is on: that plx renders its own side with the templates it bundles, and
// fetches the templates and the engine of the version it takes, which it can
// hand the answers and nothing else. What the new templates need therefore has
// to come with them. This test runs the released plx 0.134.1, from the
// registry, on repos it made, towards versions packed from this checkout, and
// the checkout's plx in both directions beside it.
//
// The versions. 0.134.1 is the released one, installed from npm. 0.135.0 and
// 0.136.0 are this checkout's packages built and packed as those versions, and
// served with the released ones by a registry of this run's own (registry.ts),
// the one the plx that runs `plx update` reads the scope's registry setting
// from, as an npm in a tenant's CI would: `@plexus-ms:registry` names it in the
// npm configuration of the run. A packed version's templates carry the version
// the package says (`variables.json`, written by the build), which is how the
// scratch copy of the package, with the version of its manifest set, makes a
// 0.135.0 out of a checkout that is on 0.134.1.
//
// What is faked, and what is not. `gh` is a shim that answers the few calls a
// run with `--to` makes of it and opens no pull request; `mise` is a shim that
// does nothing, since the birth commands and the lockfile refresh serve a
// developer's checkout and the pull request they would belong to asks for none.
// The repos are made by the plx of the version they are on, and their origins
// are bare repositories of the run's scratch directory. Nothing leaves it.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { parse } from 'yaml';
import { close, git, open, sh, tryRun } from './helpers.ts';
import { startRegistry } from './registry.ts';

const RELEASED = '0.134.1';
const FIRST = '0.135.0';
const SECOND = '0.136.0';

const WORKSPACE = join(import.meta.dirname, '..');
const CLI = join(WORKSPACE, 'packages', 'cli');
const ENGINE = join(WORKSPACE, 'packages', 'cli-template');
const NPM = 'https://registry.npmjs.org';

let here = '';
let env: NodeJS.ProcessEnv = {};
let stop: () => Promise<void> = async () => {};

/** The plx of `version`, installed below `here`, as a repo's `mise.toml` has it. */
const plxOf = (version: string) => join(here, 'plx', version, 'node_modules', '@plexus-ms', 'cli', 'dist', 'plx.js');

/** `package.json` of the tarball `file` with `change` applied, written back as the same tarball. */
function retag(file: string, change: (manifest: Record<string, unknown>) => void): void {
  const dir = join(here, 'retag');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  execFileSync('tar', ['-xzf', file, '-C', dir]);
  const path = join(dir, 'package', 'package.json');
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  change(manifest);
  writeFileSync(path, JSON.stringify(manifest));
  execFileSync('tar', ['-czf', file, '-C', dir, 'package']);
}

/** The version of the package in `dir`. */
const readVersion = (dir: string): string => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version;

/** This checkout's `@plexus-ms/cli-template` and `@plexus-ms/cli` as `version`, packed into `into`. */
function packAs(version: string, into: string): void {
  // Packed apart, since the checkout's own is named like the released one.
  const apart = join(here, `engine-${version}`);
  mkdirSync(apart, { recursive: true });
  execFileSync('pnpm', ['pack', '--pack-destination', apart], { cwd: ENGINE, stdio: 'ignore' });
  const file = join(into, `plexus-ms-cli-template-${version}.tgz`);
  execFileSync('mv', [join(apart, `plexus-ms-cli-template-${readVersion(ENGINE)}.tgz`), file]);
  retag(file, (manifest) => {
    manifest.version = version;
  });
  // The scratch copy of the package: its manifest at `version`, the engine at that version, the bundled libraries not asked for.
  const copy = join(here, `cli-${version}`);
  mkdirSync(copy, { recursive: true });
  const manifest = JSON.parse(readFileSync(join(CLI, 'package.json'), 'utf8'));
  const dependencies = { ...manifest.dependencies, '@plexus-ms/cli-template': version };
  delete dependencies['@plexus-ms/lib'];
  writeFileSync(join(copy, 'package.json'), JSON.stringify({ ...manifest, version, dependencies, scripts: {} }));
  execFileSync(process.execPath, ['build.js', join(copy, 'dist')], { cwd: CLI, stdio: 'ignore' });
  execFileSync('npm', ['pack', '--ignore-scripts', '--pack-destination', into], { cwd: copy, stdio: 'ignore' });
}

before(async () => {
  here = await open('update-released', { registry: false });
  const tarballs = join(here, 'tarballs');
  mkdirSync(tarballs);
  // The released ones come from npm, the engine and the plx that bundles the templates it was born with.
  for (const name of ['cli-template', 'cli'])
    execFileSync('npm', ['pack', `@plexus-ms/${name}@${RELEASED}`, '--registry', NPM, '--pack-destination', tarballs], {
      cwd: here,
      stdio: 'ignore',
    });
  for (const version of [FIRST, SECOND]) packAs(version, tarballs);
  const registry = await startRegistry(tarballs);
  stop = registry.stop;
  const npmrc = join(here, 'npmrc.update');
  writeFileSync(npmrc, `@plexus-ms:registry=${registry.url}\n`);
  const shims = join(here, 'shims');
  mkdirSync(shims);
  // `gh`: signed in, no pull request yet, one opened where asked; anything else answers an empty list.
  const shim = (name: string, body: string) => {
    writeFileSync(join(shims, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(shims, name), 0o755);
  };
  // A pull request is opened once per repo, which the worktree the run asks from is named after.
  const opened = `${join(here, 'gh.opened')}.$(basename "$PWD")`;
  const pull =
    '{"url":"https://example.invalid/pull/1","number":1,"isDraft":false,"state":"OPEN","author":{"login":"newborn"},"headRefOid":"0","isCrossRepository":false}';
  shim(
    'gh',
    `echo "$*" >> '${join(here, 'gh.log')}'
case "$1 $2" in
  "pr create") touch "${opened}"; echo "https://example.invalid/pull/1";;
  "pr list") if [ -e "${opened}" ]; then echo '[${pull}]'; else echo "[]"; fi;;
  "auth status") echo "ok";;
  *) echo "[]";;
esac`,
  );
  shim('mise', 'exit 0');
  env = {
    HOME: join(here, 'home'),
    XDG_CONFIG_HOME: join(here, 'xdg-config'),
    XDG_DATA_HOME: join(here, 'xdg-data'),
    XDG_CACHE_HOME: join(here, 'xdg-cache'),
    ANSIBLE_HOME: join(here, 'ansible'),
    NPM_CONFIG_USERCONFIG: npmrc,
    PATH: `${shims}:${process.env.PATH}`,
    GIT_AUTHOR_NAME: 'newborn',
    GIT_AUTHOR_EMAIL: 'newborn@example.invalid',
    GIT_COMMITTER_NAME: 'newborn',
    GIT_COMMITTER_EMAIL: 'newborn@example.invalid',
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'init.defaultBranch',
    GIT_CONFIG_VALUE_0: 'main',
    GIT_CONFIG_KEY_1: 'commit.gpgsign',
    GIT_CONFIG_VALUE_1: 'false',
  };
  mkdirSync(env.HOME as string, { recursive: true });
  for (const version of [RELEASED, FIRST, SECOND])
    await sh(
      'npm',
      [
        'install',
        '--prefix',
        join(here, 'plx', version),
        '--ignore-scripts',
        '--no-audit',
        '--no-fund',
        `@plexus-ms/cli@${version}`,
      ],
      here,
      env,
    );
});
after(async () => {
  await stop();
  await close();
});

/** How many repos were made: each has a directory and an origin of its own. */
let made = 0;

/** A repo of `kind` made by the plx of `version`, committed and pushed to an origin of its own; its directory. */
async function repoAt(
  version: string,
  kind: 'app' | 'package' | 'operations',
  answers: string[] = [],
): Promise<string> {
  const [branch, templates] =
    kind === 'operations'
      ? ['main', ['repo-operations', 'updates']]
      : [kind === 'app' ? 'develop' : 'main', ['repo-turbo', 'updates']];
  if (kind === 'package') answers = ['-a', 'publishes_packages=true', ...answers];
  made += 1;
  const name = `${kind}-${version}-${made}`;
  const dir = join(here, 'repos', name);
  const origin = join(here, 'origins', `${name}.git`);
  await sh(
    'node',
    [plxOf(version), 'new', dir, ...(templates as string[]), '-a', 'tenant=acme', ...answers],
    here,
    env,
  );
  await sh('git', ['init', '--bare', '--quiet', origin], here, env);
  await sh('git', ['checkout', '-q', '-B', branch as string], dir, env);
  await sh('git', ['remote', 'add', 'origin', origin], dir, env);
  await git(dir, 'add', '-A');
  const committed = await git(dir, 'commit', '-q', '-m', `born at ${version}`);
  if (!committed.ok) throw new Error(committed.output);
  await sh('git', ['push', '-q', 'origin', branch as string], dir, env);
  return dir;
}

/** The origin of `repo`, a bare repository. */
const originOf = (repo: string) =>
  execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: repo, encoding: 'utf8' }).trim();

/** What `plx update --to` of the plx of `by` did to `repo`: whether it succeeded, and the files of its branch for `to`. */
async function take(by: string, repo: string, to: string) {
  const ran = await tryRun('node', [plxOf(by), '-y', 'update', '--to', to, '.'], repo, env);
  const origin = originOf(repo);
  return {
    ...ran,
    read: (path: string) => execFileSync('git', ['show', `plexus/${to}:${path}`], { cwd: origin, encoding: 'utf8' }),
    /** The lines of the files of the branch that hold `text`. */
    lines: (text: string) =>
      spawnSync('git', ['grep', '-n', '-F', text, `plexus/${to}`], { cwd: origin, encoding: 'utf8' })
        .stdout.split('\n')
        .filter(Boolean),
  };
}

for (const kind of ['app', 'operations'] as const) {
  /** The repo names `version` in its marker and pins plx at it, and no line of it holds `from`. */
  const moved = (taken: Awaited<ReturnType<typeof take>>, version: string, from: string) => {
    assert.ok(taken.ok, `${taken.output}\ngh was asked:\n${readFileSync(join(here, 'gh.log'), 'utf8')}`);
    assert.match(taken.read('PLEXUS.md'), new RegExp(`^version: ${version.replaceAll('.', '\\.')}$`, 'm'));
    assert.match(
      taken.read('mise.toml'),
      new RegExp(`"npm:@plexus-ms/cli" = \\{ version = "${version.replaceAll('.', '\\.')}"`),
    );
    assert.deepEqual(taken.lines(from), [], `no line still names ${from}`);
    // The job deploy of an app repo names the version itself, so the version moves it: the branch has the file at
    // the new version, and nothing of the three-way merge is left in it.
    if (kind === 'app') {
      const push = taken.read('.github/workflows/on_push.yml');
      assert.match(
        push,
        new RegExp(`npm:@plexus-ms/cli\\[allow_low_downloads=true\\]@${version.replaceAll('.', '\\.')}`),
      );
      assert.doesNotMatch(push, /^(<<<<<<<|=======|>>>>>>>)/m);
    }
  };

  test(`${kind}: the released plx ${RELEASED} takes ${FIRST}, whose templates it can give no variable`, async () => {
    moved(await take(RELEASED, await repoAt(RELEASED, kind), FIRST), FIRST, RELEASED);
  });

  test(`${kind}: the plx of ${FIRST} takes the repo the released plx made, its old side fetched from the registry`, async () => {
    moved(await take(FIRST, await repoAt(RELEASED, kind), FIRST), FIRST, RELEASED);
  });

  test(`${kind}: the plx of ${FIRST} takes ${SECOND}, both sides after the change`, async () => {
    moved(await take(FIRST, await repoAt(FIRST, kind), SECOND), SECOND, FIRST);
  });
}

/** The repo's group `ci`, as 0.134.1 renders it empty; with `host` listed in it, the tenant's own edit, committed and pushed. */
async function listHost(repo: string, host: string): Promise<void> {
  const hosts = join(repo, 'inventory', 'hosts.yml');
  writeFileSync(hosts, readFileSync(hosts, 'utf8').replace('ci:\n  hosts: {}', `ci:\n  hosts:\n    ${host}:`));
  await git(repo, 'commit', '-q', '-am', 'a runner host in the group ci');
  await sh('git', ['push', '-q', 'origin', 'main'], repo, env);
}

for (const old of ['on-prem', 'hybrid'])
  test(`operations: a repo of ${RELEASED} answering ${old} loses the mount and the task ci, the update names the file it deletes, and an empty group goes with them`, async () => {
    const repo = await repoAt(RELEASED, 'operations', ['-a', `ci_strategy=${old}`]);
    const taken = await take(FIRST, repo, FIRST);
    assert.ok(taken.ok, taken.output);
    assert.match(taken.output, /^deleted ci\.yml$/m);
    assert.throws(() => taken.read('ci.yml'));
    assert.doesNotMatch(taken.read('mise.toml'), /^\[tasks\.ci\]$/m);
    assert.doesNotMatch(taken.read('mise.toml'), /ci\.yml/);
    assert.doesNotMatch(taken.read('inventory/hosts.yml'), /^ci:/m);
    assert.doesNotMatch(taken.output, /conflicted/);
    // Its Terraform root is added beside, and no answer is set for the playbook that is gone.
    assert.match(taken.read('ci/main.tf'), /for_each\s+= var\.hosts/);
    assert.doesNotMatch(taken.read('PLEXUS.md'), /ci_playbook/);
  });

test(`operations: a repo of ${RELEASED} that lists a host in the group ci gets a conflict in the inventory that keeps the host's lines, and the doctor reports it`, async () => {
  const repo = await repoAt(RELEASED, 'operations', ['-a', 'ci_strategy=on-prem']);
  await listHost(repo, 'runner-1.acme.example');
  const taken = await take(FIRST, repo, FIRST);
  assert.match(taken.output, /^deleted ci\.yml$/m);
  assert.match(taken.output, /^conflicted inventory\/hosts\.yml$/m);
  assert.throws(() => taken.read('ci.yml'));
  assert.doesNotMatch(taken.read('mise.toml'), /^\[tasks\.ci\]$/m);
  const hosts = taken.read('inventory/hosts.yml');
  assert.match(hosts, /^<<<<<<< /m);
  assert.match(hosts, /^>>>>>>> /m);
  assert.match(hosts, /^ci:\n {2}hosts:\n {4}runner-1\.acme\.example:$/m, 'the host’s lines stand on one side');
  // What the update can say of the files it deleted is its output; the conflict is in the pull request, and the doctor reports it.
  const clone = join(here, 'clones', 'conflicted');
  await sh('git', ['clone', '-q', '--branch', `plexus/${FIRST}`, originOf(repo), clone], here, env);
  const doctor = await tryRun('node', [plxOf(FIRST), 'doctor'], clone, env);
  assert.match(doctor.output, /`inventory\/hosts\.yml` holds a conflict marker/);
});

// The steps of the repo's own plx-update.yml, read out of the job's checkout
// and run here in their order against the repo's local origin, as the forge
// runs them: the first checkout is a clone of the origin, mise puts `plx` and
// `plx-ci` on the path (here the build's, at the version the repo is on, and
// the workspace's `plx-ci`), `plx-ci setup update` mints the App's token from
// a stand-in forge on loopback, and the second checkout, which the forge makes
// with that token, is checked to be handed it. `gh` is the stand-in above,
// which also says which token it was called with. Whether the forge runs the
// workflow is not tried here.
const CI = join(WORKSPACE, 'packages', 'cli-ci', 'dist', 'plx-ci.js');
const PRIVATE_KEY = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
  type: 'pkcs8',
  format: 'pem',
}) as string;
const MINTED = 'ghs_minted-for-my-app';

let forge: Server | undefined;
let forgeUrl = '';
after(() => forge?.close());

/** The stand-in forge on loopback: the installation of the repo, and a token for it. */
async function forgeOf(): Promise<string> {
  if (forge) return forgeUrl;
  forge = createServer((req, res) => {
    const answer = (status: number, body: unknown) => res.writeHead(status).end(JSON.stringify(body));
    if (req.method === 'GET' && req.url === '/repos/acme/my-app/installation') answer(200, { id: 7 });
    else if (req.method === 'POST' && req.url === '/app/installations/7/access_tokens') answer(201, { token: MINTED });
    else answer(404, { message: `no ${req.method} ${req.url}` });
  });
  await new Promise<void>((done) => forge?.listen(0, '127.0.0.1', done));
  forgeUrl = `http://127.0.0.1:${(forge.address() as { port: number }).port}`;
  return forgeUrl;
}

let jobs = 0;

/**
 * The job `update` of the workflow of `repo`, born by the plx of `by` and checked out from `branch`, on `event` with
 * the version `named` in the manual run's input; with the App's credentials on the forge unless `credentials` is
 * false. What each step did, the arguments `plx` was called with, and the token the second checkout was handed.
 */
async function updateJob(
  by: string,
  repo: string,
  branch: string,
  event: 'schedule' | 'workflow_dispatch',
  named = '',
  credentials = true,
) {
  const n = jobs++;
  const job = join(here, 'update-jobs', String(n));
  const temp = join(here, 'update-runner', String(n));
  const bin = join(temp, 'bin');
  mkdirSync(bin, { recursive: true });
  const calls = join(temp, 'plx.calls');
  const tokens = join(temp, 'gh.tokens');
  const script = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  script('plx', `echo "$*" >> '${calls}'\nexec node '${plxOf(by)}' "$@"`);
  script('plx-ci', `exec node '${CI}' "$@"`);
  // The releases are the one of the version the repo is on, so that a run with nothing named finds nothing newer.
  script(
    'gh',
    `echo "$GH_TOKEN $*" >> '${tokens}'\n[ "$1 $2" = "api repos/plexus-ms/compendium/releases" ] && echo '${by} 2026-01-01T00:00:00Z' && exit 0\nexec '${join(here, 'shims', 'gh')}' "$@"`,
  );
  await sh('git', ['clone', '-q', '--branch', branch, originOf(repo), job], here, env);
  const workflow = parse(readFileSync(join(job, '.github', 'workflows', 'plx-update.yml'), 'utf8'));
  const files = { GITHUB_OUTPUT: join(temp, 'output'), GITHUB_ENV: join(temp, 'env'), GITHUB_PATH: join(temp, 'path') };
  const jobEnv = {
    ...env,
    ...files,
    PATH: `${bin}:${env.PATH}`,
    GITHUB_ACTIONS: 'true',
    GITHUB_REPOSITORY: 'acme/my-app',
    GITHUB_EVENT_NAME: event,
    GITHUB_API_URL: await forgeOf(),
    RUNNER_TEMP: temp,
    RUNNER_ENVIRONMENT: 'github-hosted',
  };
  const expressions: Record<string, string> = {
    '${{ vars.GH_CLIENT_ID }}': credentials ? 'Iv1.acme' : '',
    '${{ secrets.GH_PRIVATE_KEY }}': credentials ? PRIVATE_KEY : '',
    '${{ secrets.OP_SERVICE_ACCOUNT_TOKEN }}': '',
    '${{ github.token }}': 'a-job-token',
    '${{ inputs.version }}': named,
  };
  let outputs: Record<string, string> = {};
  /** An expression of the few the workflow may hold, evaluated; any other fails here. */
  const value = (text: string): string =>
    text.replace(/\$\{\{ (.*?) \}\}/g, (whole, inner: string) => {
      if (inner === 'steps.setup.outputs.app-token') return outputs['app-token'] ?? '';
      if (inner === "github.event_name == 'workflow_dispatch' && '--now' || ''")
        return event === 'workflow_dispatch' ? '--now' : '';
      const known = expressions[whole];
      if (known === undefined) throw new Error(`an expression this file does not stand in for: ${whole}`);
      return known;
    });
  const done: { step: string; ok: boolean; output: string }[] = [];
  let checkoutToken: string | undefined;
  let failed = false;
  for (const step of workflow.jobs.update.steps as {
    id?: string;
    uses?: string;
    run?: string;
    with?: Record<string, string>;
    env?: Record<string, string>;
  }[]) {
    if (step.uses?.startsWith('actions/checkout@')) {
      if (step.with?.token) checkoutToken = value(step.with.token);
      continue;
    }
    if (step.uses?.startsWith('jdx/mise-action@')) continue;
    if (!step.run) throw new Error(`a step this file does not stand in for: ${JSON.stringify(step)}`);
    if (failed) continue;
    const stepEnv = Object.fromEntries(Object.entries(step.env ?? {}).map(([k, v]) => [k, value(v)]));
    const ran = await tryRun('bash', ['-e', '-c', value(step.run)], job, { ...jobEnv, ...stepEnv });
    done.push({ step: step.id ?? step.run, ...ran });
    if (step.id === 'setup' && ran.ok)
      outputs = Object.fromEntries(
        readFileSync(files.GITHUB_OUTPUT, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
      );
    if (!ran.ok) failed = true;
  }
  const read = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : []);
  return { done, calls: read(calls), tokens: read(tokens), checkoutToken, failed };
}

for (const [kind, branch] of [
  ['app', 'develop'],
  ['package', 'main'],
] as const) {
  test(`${kind}: the manual run of the rendered plx-update.yml names a version, mints the App's token, and pushes plexus/${SECOND} and asks for its pull request with that token as plx[bot]`, async () => {
    const repo = await repoAt(FIRST, kind);
    const run = await updateJob(FIRST, repo, branch, 'workflow_dispatch', SECOND);
    const failure = run.done.find((d) => !d.ok);
    assert.ok(!run.failed, `${failure?.step}:\n${failure?.output.slice(-600)}`);
    assert.deepEqual(run.calls, [`-y update --now --to ${SECOND}`]);
    assert.equal(run.checkoutToken, MINTED, 'the second checkout is handed the App’s token');
    const origin = originOf(repo);
    const tip = (format: string) =>
      execFileSync('git', ['log', '-1', `--format=${format}`, `plexus/${SECOND}`], {
        cwd: origin,
        encoding: 'utf8',
      }).trim();
    assert.equal(tip('%an <%ae>'), 'plx[bot] <plx-bot@users.noreply.github.com>');
    assert.equal(tip('%cn <%ce>'), 'plx[bot] <plx-bot@users.noreply.github.com>');
    const created = run.tokens.filter((line) => line.includes('pr create'));
    assert.equal(created.length, 1, run.tokens.join('\n'));
    assert.match(created[0] ?? '', new RegExp(`^${MINTED} pr create`));
  });
}

test('app: the scheduled run asks for nothing but plx -y update, and a manual run without a version for the newest', async () => {
  const repo = await repoAt(FIRST, 'app');
  const scheduled = await updateJob(FIRST, repo, 'develop', 'schedule');
  assert.ok(!scheduled.failed, scheduled.done.map((d) => d.output.slice(-600)).join('\n'));
  assert.deepEqual(scheduled.calls, ['-y update']);
  const manual = await updateJob(FIRST, repo, 'develop', 'workflow_dispatch');
  assert.ok(!manual.failed, manual.done.map((d) => d.output.slice(-600)).join('\n'));
  assert.deepEqual(manual.calls, ['-y update --now']);
});

test('app: a repo with neither the App’s credentials on the forge nor a vault fails the setup in one line that names both ways, and runs no update', async () => {
  const repo = await repoAt(FIRST, 'app');
  const run = await updateJob(FIRST, repo, 'develop', 'schedule', '', false);
  assert.ok(run.failed);
  assert.deepEqual(
    run.done.map((d) => d.step),
    ['setup'],
  );
  const lines = run.done[0]?.output.trim().split('\n') ?? [];
  assert.equal(lines.length, 1, lines.join('\n'));
  assert.match(lines[0] ?? '', /GH_CLIENT_ID.*GH_PRIVATE_KEY.*github-app/);
  assert.deepEqual(run.calls, []);
});
