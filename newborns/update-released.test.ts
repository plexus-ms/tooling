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
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { basename, dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { parse } from 'yaml';
import { close, ENVIRONMENTS, git, open, sh, tryRun } from './helpers.ts';
import { startRegistry } from './registry.ts';

const RELEASED = '0.134.1';
const FIRST = '0.135.0';
const SECOND = '0.136.0';
// The released version whose template stack renders no environment file, and the one after it, packed here.
const STACKED = '0.138.0';
const NEXT = '0.139.0';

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
    for (const released of [RELEASED, STACKED])
      execFileSync(
        'npm',
        ['pack', `@plexus-ms/${name}@${released}`, '--registry', NPM, '--pack-destination', tarballs],
        {
          cwd: here,
          stdio: 'ignore',
        },
      );
  for (const version of [FIRST, SECOND, NEXT]) packAs(version, tarballs);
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
  for (const version of [RELEASED, FIRST, SECOND, STACKED, NEXT])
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
  // A released plx lands an app repo's update on develop, the branch it was born on; a plx of this checkout lands
  // every repo's on its default branch, main.
  const branch = kind === 'app' && (version === RELEASED || version === STACKED) ? 'develop' : 'main';
  const templates = kind === 'operations' ? ['repo-operations', 'updates'] : ['repo-turbo', 'updates'];
  if (kind === 'package') answers = ['-a', 'publishes_packages=true', ...answers];
  made += 1;
  const name = `${kind}-${version}-${made}`;
  const dir = join(here, 'repos', name);
  const origin = join(here, 'origins', `${name}.git`);
  await sh('node', [plxOf(version), 'new', dir, ...templates, '-a', 'tenant=acme', ...answers], here, env);
  // The forge's default branch is the branch the repo is on, as a forge makes it when a first push creates one.
  await sh('git', ['init', '--bare', '--quiet', '--initial-branch', branch, origin], here, env);
  await sh('git', ['checkout', '-q', '-B', branch], dir, env);
  await sh('git', ['remote', 'add', 'origin', origin], dir, env);
  await git(dir, 'add', '-A');
  const committed = await git(dir, 'commit', '-q', '-m', `born at ${version}`);
  if (!committed.ok) throw new Error(committed.output);
  await sh('git', ['push', '-q', 'origin', branch], dir, env);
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
    /** Whether the branch holds a file at `path`. */
    has: (path: string) => spawnSync('git', ['cat-file', '-e', `plexus/${to}:${path}`], { cwd: origin }).status === 0,
    /** The lines of the files of the branch that hold `text`. */
    lines: (text: string) =>
      spawnSync('git', ['grep', '-n', '-F', text, `plexus/${to}`], { cwd: origin, encoding: 'utf8' })
        .stdout.split('\n')
        .filter(Boolean),
  };
}

for (const kind of ['app', 'operations'] as const) {
  /**
   * The repo names `version` in its marker and pins plx at it, and no line of it holds `from`. The workflow that
   * deploys is rendered from the declared environments, which the plx of a version before them cannot compute: a
   * repo that declares none, or is taken by such a plx, has none after the update (`deploys` false).
   */
  const moved = (taken: Awaited<ReturnType<typeof take>>, version: string, from: string, deploys: boolean) => {
    assert.ok(taken.ok, `${taken.output}\ngh was asked:\n${readFileSync(join(here, 'gh.log'), 'utf8')}`);
    assert.match(taken.read('PLEXUS.md'), new RegExp(`^version: ${version.replaceAll('.', '\\.')}$`, 'm'));
    assert.match(
      taken.read('mise.toml'),
      new RegExp(`"npm:@plexus-ms/cli" = \\{ version = "${version.replaceAll('.', '\\.')}"`),
    );
    assert.deepEqual(taken.lines(from), [], `no line still names ${from}`);
    const workflow = kind === 'app' ? '.github/workflows/on_push.yml' : '.github/workflows/deploy.yml';
    assert.equal(taken.has(workflow), deploys, workflow);
    // The job deploy names the version itself, so the version moves it: the branch has the file at the new version,
    // and nothing of the three-way merge is left in it.
    if (deploys) {
      const text = taken.read(workflow);
      assert.match(
        text,
        new RegExp(`npm:@plexus-ms/cli\\[allow_low_downloads=true\\]@${version.replaceAll('.', '\\.')}`),
      );
      assert.doesNotMatch(text, /^(<<<<<<<|=======|>>>>>>>)/m);
    }
  };

  test(`${kind}: the released plx ${RELEASED} takes ${FIRST}, whose templates it can give no variable`, async () => {
    moved(await take(RELEASED, await repoAt(RELEASED, kind), FIRST), FIRST, RELEASED, false);
  });

  test(`${kind}: the plx of ${FIRST} takes the repo the released plx made, its old side fetched from the registry`, async () => {
    moved(await take(FIRST, await repoAt(RELEASED, kind), FIRST), FIRST, RELEASED, false);
  });

  test(`${kind}: the plx of ${FIRST} takes ${SECOND}, both sides after the change`, async () => {
    const repo = await repoAt(FIRST, kind, ['-a', `environments=${ENVIRONMENTS}`]);
    moved(await take(FIRST, repo, SECOND), SECOND, FIRST, true);
  });
}

test(`operations: a repo of ${RELEASED} answering hybrid and an address loses the housekeeping workflow and the address, and the commit names the address`, async () => {
  const repo = await repoAt(RELEASED, 'operations', [
    '-a',
    'ci_strategy=hybrid',
    '-a',
    'alerts_email=ops@acme.example',
  ]);
  assert.match(
    readFileSync(join(repo, '.github', 'workflows', 'housekeeping.yml'), 'utf8'),
    /^name: housekeeping$/m,
    'born with the sweep',
  );
  const taken = await take(FIRST, repo, FIRST);
  assert.ok(taken.ok, taken.output);
  assert.throws(() => taken.read('.github/workflows/housekeeping.yml'));
  assert.doesNotMatch(taken.read('PLEXUS.md'), /^(housekeeping|alerts_email):/m);
  assert.doesNotMatch(taken.read('mise.toml'), /cli-ci/);
  const message = execFileSync('git', ['log', '-1', '--format=%B', `plexus/${FIRST}`], {
    cwd: originOf(repo),
    encoding: 'utf8',
  });
  assert.match(message, /^- PLEXUS\.md: alerts_email$/m);
});

/** A declaration of environments as a person writes it into a marker: a comment, a block, a value nested two deep. */
const DECLARATION = `# What deploys, and from where.
environments:
  staging:
    promotes_from: main
    auto_promote: true
  production:
    promotes_from: staging
`;

for (const kind of ['app', 'operations'] as const)
  test(`${kind}: a declaration of environments in the marker of a repo of ${RELEASED} stands as written when ${FIRST} is taken`, async () => {
    const repo = await repoAt(RELEASED, kind);
    const marker = join(repo, 'PLEXUS.md');
    const text = readFileSync(marker, 'utf8');
    const close = text.indexOf('\n---\n', 4);
    writeFileSync(marker, `${text.slice(0, close + 1)}${DECLARATION}${text.slice(close + 1)}`);
    await git(repo, 'commit', '-q', '-am', 'declare the environments');
    const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    await sh('git', ['push', '-q', 'origin', branch], repo, env);
    const taken = await take(FIRST, repo, FIRST);
    assert.ok(taken.ok, taken.output);
    const after = taken.read('PLEXUS.md');
    assert.ok(after.includes(DECLARATION), after);
    assert.equal(after.match(/^environments:/gm)?.length, 1, 'no default is added beside the answer');
    assert.match(after, new RegExp(`^version: ${FIRST.replaceAll('.', '\\.')}$`, 'm'));
    assert.deepEqual(parse(after.split('\n---\n')[0]?.slice(4) ?? '').environments, {
      staging: { promotes_from: 'main', auto_promote: true },
      production: { promotes_from: 'staging' },
    });
  });

/** A stack of version 0.138.0 in `repo`, at `stacks/docs`, with its files committed and pushed; the branch the repo is on. */
async function addStack(repo: string): Promise<void> {
  await sh('node', [plxOf(STACKED), 'new', 'stacks/docs', 'stack'], repo, env);
  await git(repo, 'add', '-A');
  await git(repo, 'commit', '-q', '-m', 'a stack of the released version');
  await sh('git', ['push', '-q', 'origin', 'main'], repo, env);
}

test(`operations: a stack of ${STACKED} gets no environment file from the update, which touches none the person wrote`, async () => {
  const repo = await repoAt(STACKED, 'operations');
  await addStack(repo);
  const written = 'host: deploy@own.example.com\nenv: {}\nsecrets: {}\n';
  writeFileSync(join(repo, 'stacks', 'docs', 'production.yaml'), written);
  await git(repo, 'add', '-A');
  await git(repo, 'commit', '-q', '-m', 'the production file, written by a person');
  await sh('git', ['push', '-q', 'origin', 'main'], repo, env);
  const taken = await take(NEXT, repo, NEXT);
  assert.ok(taken.ok, taken.output);
  const files = execFileSync('git', ['ls-tree', '--name-only', `plexus/${NEXT}`, 'stacks/docs/'], {
    cwd: originOf(repo),
    encoding: 'utf8',
  })
    .trim()
    .split('\n');
  // Its own file stays as written; no staging file is added, and nothing is said of one.
  assert.deepEqual(files, ['stacks/docs/PLEXUS.md', 'stacks/docs/compose.yaml', 'stacks/docs/production.yaml']);
  assert.equal(taken.read('stacks/docs/production.yaml'), written);
  assert.doesNotMatch(taken.output, /staging\.yaml/);
});

test(`app: a repo of ${STACKED}, deploying from main and develop, takes ${NEXT} by its own plx: it deploys nothing until it declares its environments, which plx apply then renders`, async () => {
  const repo = await repoAt(STACKED, 'app');
  const before = readFileSync(join(repo, '.github', 'workflows', 'on_push.yml'), 'utf8');
  assert.match(before, /branches: \[main, develop\]/);
  const taken = await take(STACKED, repo, NEXT);
  assert.ok(taken.ok, taken.output);
  // The plx of the version the repo is on computes no declaration: on_push goes, and on_commit runs on every branch.
  assert.equal(taken.has('.github/workflows/on_push.yml'), false);
  assert.match(taken.read('.github/workflows/on_commit.yml'), /^ {4}branches: \['\*\*'\]$/m);
  // On the version, whose update wrote the question's default into the marker, the person declares the environments
  // there and applies them.
  await sh('git', ['fetch', '-q', 'origin', `plexus/${NEXT}`], repo, env);
  await sh('git', ['checkout', '-q', '-B', 'declared', 'FETCH_HEAD'], repo, env);
  const marker = join(repo, 'PLEXUS.md');
  const text = readFileSync(marker, 'utf8');
  assert.match(text, /^environments: \{\}$/m);
  writeFileSync(marker, text.replace(/^environments: \{\}\n/m, DECLARATION));
  const applied = await tryRun('node', [plxOf(NEXT), '-y', 'apply'], repo, env);
  assert.ok(applied.ok, applied.output);
  const workflows = join(repo, '.github', 'workflows');
  assert.match(readFileSync(join(workflows, 'on_push.yml'), 'utf8'), /branches: \[env\/staging, env\/production\]/);
  assert.match(
    readFileSync(join(workflows, 'on_commit.yml'), 'utf8'),
    /branches-ignore: \[env\/staging, env\/production\]/,
  );
  assert.match(readFileSync(join(workflows, 'promote-staging.yml'), 'utf8'), /plx -y promote staging/);
});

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
// and run here in their order, as the forge runs them, against the repo's
// origin, which is served over HTTP on loopback by git's own http-backend and
// logs the credential of every request. What of a step this file stands in for:
//
//   actions/checkout       a clone with the credential `token:` names (the job's own token where it names none),
//                          persisted as an extra header of the checkout's git config; a second checkout removes
//                          what the first persisted, persists its own, and cleans the working tree and resets it,
//                          as the action does at the pin (git-auth-helper.ts, git-directory-helper.ts)
//   jdx/mise-action        what the repo's mise.toml pins puts on the path: the build's `plx`, the workspace's
//                          `plx-ci`, each only where the file pins it
//   run                    the command, in bash, with the step's `env:` evaluated by the few expressions of the
//                          forge's syntax the file holds (`a.b`, and `a.b == 'c'`), which the contexts of the
//                          event answer: on a schedule the context `inputs` is not available, so the version
//                          is null, which the forge's string conversion makes '' (its documentation, expressions,
//                          "Functions"), and a boolean is 'true' or 'false' there
//
// `gh` is the stand-in above, which also logs the token it was called with, and answers the releases the test names.
// The App is a stand-in forge on loopback with a generated key. Whether the forge runs the workflow is not tried.
const CI = join(WORKSPACE, 'packages', 'cli-ci', 'dist', 'plx-ci.js');
const PRIVATE_KEY = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
  type: 'pkcs8',
  format: 'pem',
}) as string;
const MINTED = 'ghs_minted-for-my-app';
const JOB_TOKEN = 'a-job-token';

let forge: Server | undefined;
let forgeUrl = '';
const servers: Server[] = [];
after(() => {
  forge?.close();
  for (const server of servers) server.close();
});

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

/** One request to an origin: what it asked for and the credential it carried. */
interface Request {
  path: string;
  user: string;
}

/** The bare repository `bare` served over HTTP by `git http-backend`, every request logged; its URL. */
async function serve(bare: string, log: Request[]): Promise<string> {
  execFileSync('git', ['config', 'http.receivepack', 'true'], { cwd: bare });
  const server = createServer((req, res) => {
    const [path = '', query = ''] = (req.url ?? '').split('?');
    const basic = /^basic (.*)$/i.exec(req.headers.authorization ?? '')?.[1] ?? '';
    log.push({
      path: `${path}?${query}`,
      user: Buffer.from(basic, 'base64')
        .toString()
        .replace(/^x-access-token:/, ''),
    });
    const cgi = spawn('git', ['http-backend'], {
      env: {
        ...process.env,
        GIT_PROJECT_ROOT: dirname(bare),
        GIT_HTTP_EXPORT_ALL: '1',
        REQUEST_METHOD: req.method ?? 'GET',
        PATH_INFO: path,
        QUERY_STRING: query,
        CONTENT_TYPE: req.headers['content-type'] ?? '',
        HTTP_CONTENT_ENCODING: req.headers['content-encoding'] ?? '',
        REMOTE_USER: 'x-access-token',
      },
    });
    req.pipe(cgi.stdin);
    const out: Buffer[] = [];
    cgi.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    cgi.on('close', () => {
      const all = Buffer.concat(out);
      const split = all.indexOf('\r\n\r\n');
      const head = all.subarray(0, split).toString().split('\r\n');
      const status = Number(/^Status: (\d+)/m.exec(head.join('\n'))?.[1] ?? 200);
      res.writeHead(
        status,
        Object.fromEntries(
          head.filter((h) => !h.startsWith('Status:')).map((h) => h.split(': ', 2) as [string, string]),
        ),
      );
      res.end(all.subarray(split + 4));
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as { port: number }).port}/${basename(bare)}`;
}

/** The pins of a repo's `mise.toml` that bring a tool of this workspace: `plx`, `plx-ci`. */
const pinnedBy = (mise: string): string[] =>
  [...mise.matchAll(/^"npm:@plexus-ms\/(cli|cli-ci)" = /gm)].map((m) => (m[1] === 'cli' ? 'plx' : 'plx-ci'));

/** What the event gives an expression of the workflow: the contexts the file reads. */
function contextsOf(event: string, named: string, credentials: boolean, outputs: Record<string, string>) {
  return {
    github: { event_name: event, token: JOB_TOKEN },
    // `inputs` is there for a manual start alone.
    inputs: event === 'workflow_dispatch' ? { version: named } : undefined,
    vars: { GH_CLIENT_ID: credentials ? 'Iv1.acme' : '' },
    secrets: { GH_PRIVATE_KEY: credentials ? PRIVATE_KEY : '', OP_SERVICE_ACCOUNT_TOKEN: '' },
    steps: { setup: { outputs } },
  } as Record<string, unknown>;
}

/** `${{ … }}` of a text evaluated: a path into a context, or a path compared with a string; null is '', a boolean 'true' or 'false'. */
function evaluate(text: string, contexts: Record<string, unknown>): string {
  return text.replace(/\$\{\{ (.*?) \}\}/g, (_whole, inner: string) => {
    const [path = '', literal] = inner.split(' == ');
    const found = path
      .split('.')
      .reduce<unknown>((at, key) => (at as Record<string, unknown> | undefined)?.[key], contexts);
    if (!/^[\w.-]+$/.test(path) || !((path.split('.')[0] ?? '') in contexts))
      throw new Error(`an expression this file does not stand in for: ${inner}`);
    const value =
      literal === undefined ? found : String(found ?? '').toLowerCase() === literal.replace(/^'|'$/g, '').toLowerCase();
    return value === undefined || value === null ? '' : String(value);
  });
}

let jobs = 0;

/**
 * The job `update` of the workflow of `repo`, born by the plx of `by`, on `event` with the version `named` in a manual
 * start's input, the releases the forge lists being `releases`; with the App's credentials on the forge unless
 * `credentials` is false. What each step did, the calls `plx` and `gh` got, and the credential of each request the
 * origin served.
 */
async function updateJob(
  by: string,
  repo: string,
  branch: string,
  event: 'schedule' | 'workflow_dispatch',
  { named = '', releases = [`${by} 2026-01-01T00:00:00Z`], credentials = true } = {},
) {
  const n = jobs++;
  const job = join(here, 'update-jobs', String(n));
  const temp = join(here, 'update-runner', String(n));
  const bin = join(temp, 'bin');
  const own = join(temp, 'runner-bin');
  mkdirSync(bin, { recursive: true });
  mkdirSync(own, { recursive: true });
  const calls = join(temp, 'plx.calls');
  const tokens = join(temp, 'gh.tokens');
  const script = (dir: string, name: string, body: string) => {
    writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
  };
  writeFileSync(join(temp, 'releases'), `${releases.join('\n')}\n`);
  // The runner's own gh: the stand-in above, with the releases of this run.
  script(
    own,
    'gh',
    `echo "$GH_TOKEN $*" >> '${tokens}'\n[ "$1 $2" = "api repos/plexus-ms/compendium/releases" ] && cat '${join(temp, 'releases')}' && exit 0\nexec '${join(here, 'shims', 'gh')}' "$@"`,
  );
  const log: Request[] = [];
  const url = await serve(originOf(repo), log);
  const files = { GITHUB_OUTPUT: join(temp, 'output'), GITHUB_ENV: join(temp, 'env'), GITHUB_PATH: join(temp, 'path') };
  const jobEnv = {
    ...env,
    ...files,
    PATH: `${own}:${env.PATH}`,
    GITHUB_ACTIONS: 'true',
    GITHUB_REPOSITORY: 'acme/my-app',
    GITHUB_EVENT_NAME: event,
    GITHUB_API_URL: await forgeOf(),
    RUNNER_TEMP: temp,
    RUNNER_ENVIRONMENT: 'github-hosted',
  };
  let outputs: Record<string, string> = {};
  const header = (token: string) => `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;
  const checkedOut = async (token: string) => {
    if (existsSync(join(job, '.git'))) {
      // A second checkout: the action removes the credential the first persisted, persists its own, and cleans.
      await git(job, 'config', '--local', '--unset-all', 'http.extraheader');
      await git(job, 'config', '--local', 'http.extraheader', header(token));
      await git(job, 'clean', '-ffdx');
      await git(job, 'reset', '--hard', 'HEAD');
      return sh('git', ['fetch', '-q', 'origin', branch], job, env);
    }
    await sh(
      'git',
      ['-c', `http.extraheader=${header(token)}`, 'clone', '-q', '--branch', branch, url, job],
      here,
      env,
    );
    await git(job, 'config', '--local', 'http.extraheader', header(token));
  };
  const done: { step: string; ok: boolean; output: string }[] = [];
  let failed = false;
  let workflow: { jobs: { update: { steps: Step[] } } } | undefined;
  interface Step {
    id?: string;
    uses?: string;
    run?: string;
    with?: Record<string, string>;
    env?: Record<string, string>;
  }
  const steps = (): Step[] => workflow?.jobs.update.steps ?? [];
  // The workflow is read from the first checkout, as the forge reads it; the steps are then taken in order.
  await checkedOut(JOB_TOKEN);
  workflow = parse(readFileSync(join(job, '.github', 'workflows', 'plx-update.yml'), 'utf8'));
  for (const step of steps().slice(1)) {
    const contexts = contextsOf(event, named, credentials, outputs);
    if (step.uses?.startsWith('actions/checkout@')) {
      await checkedOut(evaluate(step.with?.token ?? '${{ github.token }}', contexts));
      continue;
    }
    if (step.uses?.startsWith('jdx/mise-action@')) {
      for (const tool of pinnedBy(readFileSync(join(job, 'mise.toml'), 'utf8')))
        script(
          bin,
          tool,
          tool === 'plx'
            ? `echo "$* TO=$PLX_UPDATE_TO NOW=$PLX_UPDATE_NOW" >> '${calls}'\nexec node '${plxOf(by)}' "$@"`
            : `exec node '${CI}' "$@"`,
        );
      jobEnv.PATH = `${bin}:${jobEnv.PATH}`;
      continue;
    }
    if (!step.run) throw new Error(`a step this file does not stand in for: ${JSON.stringify(step)}`);
    if (failed) continue;
    assert.doesNotMatch(step.run, /\$/, 'a command holds no expression and no variable');
    const stepEnv = Object.fromEntries(Object.entries(step.env ?? {}).map(([k, v]) => [k, evaluate(v, contexts)]));
    const ran = await tryRun('bash', ['-e', '-c', step.run], job, { ...jobEnv, ...stepEnv });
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
  const branchOnOrigin = (name: string) =>
    spawnSync('git', ['rev-parse', '--verify', '--quiet', name], { cwd: originOf(repo) }).status === 0;
  return {
    done,
    calls: read(calls),
    tokens: read(tokens),
    failed,
    log,
    pushed: branchOnOrigin,
    output: () => done.map((d) => d.output.slice(-600)).join('\n'),
  };
}

for (const [kind, branch] of [
  ['app', 'main'],
  ['package', 'main'],
  ['operations', 'main'],
] as const) {
  const pushedAs = (log: Request[]) => log.filter((r) => r.path.includes('git-receive-pack')).map((r) => r.user);

  test(`${kind}: a manual start naming a version mints the App's token and pushes plexus/${SECOND} as plx[bot] with it, the checkout's credential replaced`, async () => {
    const repo = await repoAt(FIRST, kind);
    // The newest release is one that is not there to fetch: only the version named can be taken.
    const run = await updateJob(FIRST, repo, branch, 'workflow_dispatch', {
      named: SECOND,
      releases: [`${FIRST} 2026-01-01T00:00:00Z`, '0.999.0 2026-01-02T00:00:00Z'],
    });
    assert.ok(!run.failed, run.output());
    assert.deepEqual(run.calls, [`-y update TO=${SECOND} NOW=true`]);
    assert.ok(run.pushed(`plexus/${SECOND}`));
    const tip = (format: string) =>
      execFileSync('git', ['log', '-1', `--format=${format}`, `plexus/${SECOND}`], {
        cwd: originOf(repo),
        encoding: 'utf8',
      }).trim();
    assert.equal(tip('%an <%ae>'), 'plx[bot] <plx-bot@users.noreply.github.com>');
    assert.equal(tip('%cn <%ce>'), 'plx[bot] <plx-bot@users.noreply.github.com>');
    const created = run.tokens.filter((line) => line.includes('pr create'));
    assert.equal(created.length, 1, run.tokens.join('\n'));
    assert.match(created[0] ?? '', new RegExp(`^${MINTED} pr create`));
    // The first checkout is the job's own token, and from the second on every request is the App's, the pushes included.
    const second = run.log.findIndex((r) => r.user === MINTED);
    assert.ok(second > 0 && run.log.slice(0, second).every((r) => r.user === JOB_TOKEN), JSON.stringify(run.log));
    assert.ok(
      run.log.slice(second).every((r) => r.user === MINTED),
      JSON.stringify(run.log),
    );
    assert.deepEqual(
      pushedAs(run.log).filter((user) => user !== MINTED),
      [],
    );
    assert.ok(pushedAs(run.log).length > 0, 'the branch was pushed');
  });

  test(`${kind}: a manual start without a version takes the newest, and the scheduled run only what its step and interval allow`, async () => {
    const repo = await repoAt(FIRST, kind);
    const fresh = [`${FIRST} 2026-01-01T00:00:00Z`, `${SECOND} ${new Date().toISOString()}`];
    const scheduled = await updateJob(FIRST, repo, branch, 'schedule', { releases: fresh });
    assert.ok(!scheduled.failed, scheduled.output());
    assert.deepEqual(scheduled.calls, ['-y update TO= NOW=false']);
    assert.ok(!scheduled.pushed(`plexus/${SECOND}`), 'a minor version a day old is not taken on the schedule');
    const manual = await updateJob(FIRST, repo, branch, 'workflow_dispatch', { releases: fresh });
    assert.ok(!manual.failed, manual.output());
    assert.deepEqual(manual.calls, ['-y update TO= NOW=true']);
    assert.ok(manual.pushed(`plexus/${SECOND}`), 'a person who asks gets the newest');
  });
}

test('app: a repo with neither the App’s credentials on the forge nor a vault fails the setup in one line that names both ways, and runs no update', async () => {
  const repo = await repoAt(FIRST, 'app');
  const run = await updateJob(FIRST, repo, 'main', 'schedule', { credentials: false });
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
