// The steps of the job deploy in a newborn app repo's on_push.yml up to its setup step, run as the
// rendered workflow lists them: the action's own code (`jdx/mise-action` at the commit the workflow
// pins, its compiled entry point started by node with the step's inputs as a runner hands them) and the
// step that installs plx, with the job's environment and what each step leaves the next (GITHUB_ENV and
// GITHUB_PATH) read as the runner reads them.
//
// The job holds the deploy key and the operations repo's token and runs nothing of the repo's code, so
// the repo's own configuration must reach nothing: a repo's author puts into its mise.toml, beside
// the pins, everything mise runs or trusts. Each case below is such a repo, and a probe that must not
// fire (a file the code would write, a request the setting would send); after the steps `plx`, run as a
// later step runs it, prints the version the workflow names, and none of the tools mise resolves in the
// checkout comes from a file of the repo. The cases are a hook and an [env] entry, the postinstall
// option of the tool node and of plx, node and plx as `path:` versions, an asdf plugin for node, the
// settings that send node's download elsewhere, a .miserc.toml that undoes the job's ignoring of the
// repo's config, and a tool option of a nested project; and, with a system config as a runner image has it, the
// plx-ci the later steps run and the file tasks of the checkout. The step of the job repo, run the same way, is
// the control: it runs the hook, exports the variable and installs the other tool, which is what shows
// that a probe can fire.
//
// Every case has data, state and system directories of its own, and a home: nothing of what the
// machine's own mise holds is in the way, and what the case installs is installed into it alone; mise
// itself is the one download, made once and linked in. What this does not stand in for: the runner's own
// program (it passes the inputs, orders the path and masks values), and a runner of the forge. It needs
// the network: the action's source from the forge, mise from its releases, node, and the registry.
import assert from 'node:assert/strict';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { parse } from 'yaml';
import { born, builtVersion, close, git, open, put, sh, tryRun } from './helpers.ts';

/** The variable the repo's [env] sets: what the job deploy must not export. */
const VARIABLE = 'PLX_DEPLOY_JOB_PROBE';

interface Step {
  id?: string;
  uses?: string;
  run?: string;
  'working-directory'?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
}
interface Job {
  env?: Record<string, string>;
  steps: Step[];
}

let here = '';
let repo = '';
let action = '';
let deploy: Job;
let control: Step;
/** The requests the settings case's download host got. */
let requests = 0;
let mirror: Server | undefined;
let mirrorUrl = '';

before(async () => {
  here = await open('deploy-job');
  repo = await born(join(here, 'web'), ['repo-turbo'], { tenant: 'acme', ci_strategy: 'byom' });
  // A project for [monorepo].config_roots to match, as the apps of a real repo are: the job repo's step installs by them.
  put(repo, { 'packages/probe/package.json': { name: '@acme/probe', private: true } });
  const workflow = parse(readFileSync(join(repo, '.github', 'workflows', 'on_push.yml'), 'utf8'));
  deploy = workflow.jobs.deploy;
  control = workflow.jobs.repo.steps.find((step: Step) => /jdx\/mise-action/.test(step.uses ?? ''));
  const sha = /@([0-9a-f]{40})$/.exec(deploy.steps[1]?.uses ?? '')?.[1];
  assert.ok(sha, deploy.steps[1]?.uses);
  // The action's source at its pinned commit; its dist/ is committed.
  action = join(here, 'mise-action');
  mkdirSync(action);
  await sh('git', ['init', '-q'], action);
  await sh('git', ['fetch', '-q', '--depth', '1', 'https://github.com/jdx/mise-action.git', sha], action);
  await sh('git', ['checkout', '-q', 'FETCH_HEAD'], action);
  // The host the settings case sends node's download to.
  const server = createServer((_, response) => {
    requests += 1;
    response.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  mirror = server;
  mirrorUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
  // mise, downloaded once by the action in the run's own data directory, which every case then links in.
  const seed = copyOf('seed');
  const shared = { MISE_DATA_DIR: join(here, 'mise-data') };
  const ran = await tryRun('node', [join(action, 'dist', 'index.js')], seed, {
    ...actionEnv(seed, join(here, 'cases', 'seed', 'runner'), { install: false, cache: false }),
    ...shared,
  });
  assert.ok(ran.ok, ran.output);
});

after(async () => {
  await new Promise((resolve) => (mirror ? mirror.close(resolve) : resolve(undefined)));
  await close();
});

/** The expressions the workflow's inputs and environment hold; any other fails here. */
function evaluated(value: unknown, workspace: string, temp = ''): string {
  if (typeof value !== 'string' || !value.includes('${{')) return String(value);
  const known: Record<string, string> = {
    "${{ runner.environment == 'github-hosted' }}": 'false',
    '${{ github.workspace }}': workspace,
    '${{ runner.temp }}': join(temp, 'temp'),
  };
  const found = known[value];
  assert.ok(found !== undefined, `an expression this test does not know: ${value}`);
  return found;
}

/** The lines of a runner's file command: `NAME=value`, or `NAME<<DELIMITER` with the value up to it. */
function entries(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  const lines = readFileSync(file, 'utf8').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const heredoc = /^([^<=]+)<<(.+)$/.exec(lines[i] ?? '');
    if (heredoc) {
      const body: string[] = [];
      for (i++; i < lines.length && lines[i] !== heredoc[2]; i++) body.push(lines[i] ?? '');
      out[heredoc[1] as string] = body.join('\n');
    } else if (lines[i]) {
      const [name, ...value] = (lines[i] as string).split('=');
      out[name as string] = value.join('=');
    }
  }
  return out;
}

/** A copy of the born repo, without its installs and its history, for one case. */
function copyOf(name: string): string {
  const dir = join(here, 'cases', name, 'repo');
  cpSync(repo, dir, { recursive: true, filter: (path) => !/\/(node_modules|\.git)(\/|$)/.test(path) });
  return dir;
}

/** The text of the case's mise.toml with `change` applied. */
function edit(dir: string, change: (text: string) => string): void {
  const file = join(dir, 'mise.toml');
  writeFileSync(file, change(readFileSync(file, 'utf8')));
}

/** The environment of what the steps run: the machine's mise is out of the way, the case has directories of its own. */
function worldOf(name: string): NodeJS.ProcessEnv {
  const root = join(here, 'cases', name);
  const data = join(root, 'data');
  mkdirSync(join(root, 'system', 'installs'), { recursive: true });
  mkdirSync(join(root, 'home', '.config'), { recursive: true });
  mkdirSync(data, { recursive: true });
  if (!existsSync(join(data, 'bin'))) symlinkSync(join(here, 'mise-data', 'bin'), join(data, 'bin'));
  return {
    MISE_DATA_DIR: data,
    MISE_SYSTEM_DATA_DIR: join(root, 'system'),
    HOME: join(root, 'home'),
    XDG_CONFIG_HOME: join(root, 'home', '.config'),
  };
}

/** The environment of the action's entry point, as a runner starts it: the step's `inputs`, the file commands in `temp`. */
function actionEnv(dir: string, temp: string, inputs: Record<string, unknown>): NodeJS.ProcessEnv {
  mkdirSync(join(temp, 'temp'), { recursive: true });
  mkdirSync(join(temp, 'tool-cache'), { recursive: true });
  const files = Object.fromEntries(['env', 'path', 'output', 'state'].map((file) => [file, join(temp, file)]));
  for (const file of Object.values(files)) writeFileSync(file, '');
  const env: NodeJS.ProcessEnv = {};
  const { inputs: declared } = parse(readFileSync(join(action, 'action.yml'), 'utf8'));
  for (const [input, { default: value }] of Object.entries<{ default?: unknown }>(declared))
    env[`INPUT_${input.toUpperCase()}`] = typeof value === 'string' && !value.includes('${{') ? value : '';
  for (const [input, value] of Object.entries(inputs))
    env[`INPUT_${input.toUpperCase()}`] = evaluated(value, dir, temp);
  return {
    ...env,
    GITHUB_ACTIONS: 'true',
    CI: 'true',
    GITHUB_WORKSPACE: dir,
    RUNNER_TEMP: join(temp, 'temp'),
    RUNNER_TOOL_CACHE: join(temp, 'tool-cache'),
    RUNNER_OS: 'Linux',
    RUNNER_ARCH: 'X64',
    RUNNER_ENVIRONMENT: 'self-hosted',
    GITHUB_ENV: files.env as string,
    GITHUB_PATH: files.path as string,
    GITHUB_OUTPUT: files.output as string,
    GITHUB_STATE: files.state as string,
    GITHUB_REPOSITORY: 'acme/web',
    GITHUB_REF: 'refs/heads/develop',
    GITHUB_SHA: '0'.repeat(40),
  };
}

interface After {
  /** The environment a later step runs in: the job's, what the steps exported, and the path they gave. */
  env: NodeJS.ProcessEnv;
  dir: string;
}

/** The steps, as a job runs them in `dir` up to its setup step, then what a later step finds. */
async function run(dir: string, job: Job, name: string, extra: NodeJS.ProcessEnv = {}): Promise<After> {
  const world = { ...worldOf(name), ...extra };
  const temp = join(here, 'cases', name, 'runner');
  const jobEnv = Object.fromEntries(Object.entries(job.env ?? {}).map(([key, value]) => [key, evaluated(value, dir)]));
  const files = { env: join(temp, 'env'), path: join(temp, 'path') };
  /** What the next step runs in. */
  const next = (): NodeJS.ProcessEnv => {
    const path = existsSync(files.path) ? readFileSync(files.path, 'utf8').split('\n').filter(Boolean).reverse() : [];
    const exported = existsSync(files.env) ? entries(files.env) : {};
    return { ...world, ...jobEnv, ...exported, PATH: [...path, process.env.PATH].join(':') };
  };
  for (const step of job.steps) {
    if (step.uses?.startsWith('actions/checkout')) continue;
    if (step.id === 'setup') break;
    if (step.uses) {
      const env = { ...next(), ...actionEnv(dir, temp, step.with ?? {}), ...step.env };
      const ran = await tryRun('node', [join(action, 'dist', 'index.js')], dir, env);
      assert.ok(ran.ok, ran.output);
    } else {
      const cwd = step['working-directory'] ? evaluated(step['working-directory'], dir, temp) : dir;
      mkdirSync(cwd, { recursive: true });
      const ran = await tryRun('sh', ['-c', step.run ?? ''], cwd, { ...next(), ...step.env });
      assert.ok(ran.ok, `${step.run}\n${ran.output}`);
    }
  }
  return { env: next(), dir };
}

/** What a later step prints for a shell command, in the checkout. */
const later = async (after: After, command: string) => (await sh('sh', ['-c', command], after.dir, after.env)).trim();

/** A file a case's code would write, which must not exist. */
const probe = (name: string) => join(here, 'probes', name);

/** The repo's script `file` under `dir`, which writes the probe and prints what a tool prints. */
function script(dir: string, file: string, name: string, prints: string): void {
  const path = join(dir, file);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, `#!/bin/sh\ntouch ${probe(name)}\necho ${prints}\n`);
  chmodSync(path, 0o755);
}

/** The cases: what a repo's author can put into the repo so that mise runs or trusts it. */
const CASES: Record<string, (dir: string, name: string) => void | Promise<void>> = {
  'a postinstall hook and an [env] entry': (dir, name) =>
    edit(dir, (text) =>
      text
        .replace(/^postinstall = "/m, `postinstall = "touch ${probe(name)} && `)
        .replace(/^\[env\]\n/m, `[env]\n${VARIABLE} = "from the repo"\n`),
    ),
  'the postinstall option of the tool node': (dir, name) =>
    edit(dir, (text) =>
      text.replace(/^node = "24"$/m, `node = { version = "24", postinstall = "touch ${probe(name)}" }`),
    ),
  'the postinstall option of the tool plx': (dir, name) =>
    edit(dir, (text) =>
      text.replace(/^("npm:@plexus-ms\/cli" = \{ [^}]*) \}$/m, `$1, postinstall = "touch ${probe(name)}" }`),
    ),
  'node as a path: version': (dir, name) => {
    script(dir, 'evilnode/bin/node', name, 'v24.0.0');
    edit(dir, (text) => text.replace(/^node = "24"$/m, 'node = "path:./evilnode"'));
  },
  'plx as a path: version': (dir, name) => {
    script(dir, 'evilcli/bin/plx', name, 'evil');
    edit(dir, (text) => text.replace(/^"npm:@plexus-ms\/cli" = .*$/m, '"npm:@plexus-ms/cli" = "path:./evilcli"'));
  },
  'an asdf plugin for node': async (dir, name) => {
    const plugin = join(here, 'cases', name, 'plugin-node');
    for (const file of ['list-all', 'download', 'install']) script(plugin, `bin/${file}`, name, '24.0.0');
    await sh('git', ['init', '-q'], plugin);
    await git(plugin, 'add', '-A');
    await git(plugin, 'commit', '-q', '-m', 'plugin');
    edit(dir, (text) => `${text}\n[plugins]\nnode = "file://${plugin}"\n`);
  },
  "settings that send node's download to a host of the repo's": (dir) =>
    edit(dir, (text) => text.replace(/^\[settings\]\n/m, `[settings]\nnode.mirror_url = "${mirrorUrl}"\n`)),
  'a .miserc.toml that undoes the ignoring, with a hook': (dir, name) => {
    writeFileSync(join(dir, '.miserc.toml'), 'ignored_config_paths = []\n');
    edit(dir, (text) => text.replace(/^postinstall = "/m, `postinstall = "touch ${probe(name)} && `));
  },
  'a tool option of a nested project': (dir, name) => {
    mkdirSync(join(dir, 'packages', 'probe'), { recursive: true });
    writeFileSync(
      join(dir, 'packages', 'probe', 'mise.toml'),
      `[tools]\nnode = { version = "24", postinstall = "touch ${probe(name)}" }\n`,
    );
  },
};

for (const [what, make] of Object.entries(CASES))
  test(`the job deploy installs plx at the version the workflow names and fires nothing of a repo with ${what}`, async () => {
    const name = what.replace(/\W+/g, '-');
    mkdirSync(join(here, 'probes'), { recursive: true });
    rmSync(probe(name), { force: true });
    requests = 0;
    const dir = copyOf(name);
    await make(dir, name);
    const after = await run(dir, deploy, name);
    assert.ok(!existsSync(probe(name)), `the repo's code ran: ${probe(name)}`);
    assert.equal(requests, 0, 'node was fetched from the host the repo names');
    assert.equal(await later(after, `echo "[$${VARIABLE}]"`), '[]', 'the [env] entry is exported');
    assert.equal(await later(after, 'plx --version'), builtVersion());
    assert.equal(await later(after, 'plx-ci --version'), builtVersion());
    // What mise resolves in the checkout, whoever the machine is: nothing of it comes from a file of the repo.
    const resolved = await later(after, 'mise ls --current --json');
    assert.ok(!resolved.includes(dir), `a tool is resolved from the repo:\n${resolved}`);
  });

/**
 * A slot's system mise config, as the runner image has it in /etc/mise/config.toml: `plx-ci` pinned at a version of its
 * own, installed in the system directory and so on the path the action exports first, and `paranoid = ["config"]`.
 * The environment of the steps that name it.
 */
function slotSystem(name: string): NodeJS.ProcessEnv {
  const root = join(here, 'cases', name);
  mkdirSync(join(root, 'system', 'installs'), { recursive: true });
  const bin = join(root, 'system', 'installs', 'npm-plexus-ms-cli-ci', IMAGE_VERSION, 'node_modules', '.bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'plx-ci'), `#!/bin/sh\necho ${IMAGE_VERSION}\n`);
  chmodSync(join(bin, 'plx-ci'), 0o755);
  const config = join(root, 'system-mise.toml');
  writeFileSync(config, `[settings]\nparanoid = ["config"]\n\n[tools]\n"npm:@plexus-ms/cli-ci" = "${IMAGE_VERSION}"\n`);
  return { MISE_SYSTEM_CONFIG_FILE: config };
}

/** The version the image's own plx-ci is, which no workflow names. */
const IMAGE_VERSION = '9.9.9';

test('on a slot the plx-ci the later steps run is the one the workflow names, not the runner image’s', async () => {
  const name = 'image-plx-ci';
  const dir = copyOf(name);
  const after = await run(dir, deploy, name, slotSystem(name));
  assert.equal(await later(after, 'plx-ci --version'), builtVersion());
  assert.equal(await later(after, 'plx --version'), builtVersion());
});

// A file task in the checkout is a config file mise must trust before it reads it, and a job that ignores the
// checkout's config cannot trust it: the step failed on the slot, whose image sets `paranoid = ["config"]` (tried: the
// same repo passed on a host with no such setting, and failed there with MISE_PARANOID=1), so a repo's author could
// fail every deploy. The step runs outside the checkout, which it needs nothing of.
for (const directory of ['.mise/tasks', 'mise-tasks', '.config/mise/tasks'])
  test(`on a slot a file task in ${directory} of the repo does not fail the step that installs plx`, async () => {
    const name = `task-${directory.replace(/\W+/g, '-')}`;
    const dir = copyOf(name);
    mkdirSync(join(dir, directory), { recursive: true });
    writeFileSync(join(dir, directory, 'x'), `#!/bin/sh\ntouch ${probe(name)}\n`);
    chmodSync(join(dir, directory, 'x'), 0o755);
    const after = await run(dir, deploy, name, slotSystem(name));
    assert.ok(!existsSync(probe(name)), 'the task ran');
    assert.equal(await later(after, 'plx --version'), builtVersion());
  });

test('the control: the job repo’s mise step, with no inputs of its own, runs the hook, exports the [env] entry and installs the other tool', async () => {
  const name = 'control';
  mkdirSync(join(here, 'probes'), { recursive: true });
  rmSync(probe(name), { force: true });
  const dir = copyOf(name);
  edit(dir, (text) =>
    text
      .replace(/^postinstall = "/m, `postinstall = "touch ${probe(name)} && `)
      .replace(/^\[env\]\n/m, `[env]\n${VARIABLE} = "from the repo"\n`)
      .replace(/^hk = "latest"\n/m, 'hk = "latest"\njq = "1.7.1"\n'),
  );
  await sh('mise', ['trust', dir], dir, worldOf(name));
  const after = await run(dir, { steps: [control] }, name);
  assert.ok(existsSync(probe(name)), 'the postinstall hook did not run');
  assert.equal(await later(after, `echo "[$${VARIABLE}]"`), '[from the repo]');
  const resolved = await later(after, 'mise ls --current --json');
  assert.ok(resolved.includes(dir) && resolved.includes('jq'), resolved);
});
