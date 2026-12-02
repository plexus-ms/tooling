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
import { chmodSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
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

/** This checkout's `@plexus-ms/cli-template` and `@plexus-ms/cli` as `version`, packed into `into`. */
function packAs(version: string, into: string): void {
  execFileSync('pnpm', ['pack', '--pack-destination', into], { cwd: ENGINE, stdio: 'ignore' });
  const [engine] = execFileSync('ls', [into], { encoding: 'utf8' })
    .split('\n')
    .filter((f) => f.startsWith('plexus-ms-cli-template-') && f.endsWith('.tgz'));
  const file = join(into, `plexus-ms-cli-template-${version}.tgz`);
  execFileSync('mv', [join(into, engine as string), file]);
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
  shim(
    'gh',
    'case "$1 $2" in "pr create") echo "https://example.invalid/pull/1";; "pr list") echo "[]";; "auth status") echo "ok";; *) echo "[]";; esac',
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
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'init.defaultBranch',
    GIT_CONFIG_VALUE_0: 'main',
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

/** A repo of `kind` made by the plx of `version`, committed and pushed to an origin of its own; its directory. */
async function repoAt(version: string, kind: 'app' | 'operations'): Promise<string> {
  const [branch, templates] =
    kind === 'app' ? ['develop', ['repo-turbo', 'updates']] : ['main', ['repo-operations', 'updates']];
  const dir = join(here, 'repos', `${kind}-${version}`);
  const origin = join(here, 'origins', `${kind}-${version}.git`);
  await sh('node', [plxOf(version), 'new', dir, ...(templates as string[]), '-a', 'tenant=acme'], here, env);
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
    assert.ok(taken.ok, taken.output);
    assert.match(taken.read('PLEXUS.md'), new RegExp(`^version: ${version.replaceAll('.', '\\.')}$`, 'm'));
    assert.match(
      taken.read('mise.toml'),
      new RegExp(`"npm:@plexus-ms/cli" = \\{ version = "${version.replaceAll('.', '\\.')}"`),
    );
    assert.deepEqual(taken.lines(from), [], `no line still names ${from}`);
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
