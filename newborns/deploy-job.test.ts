// The mise step of the job deploy in a newborn app repo's on_push.yml, run with
// the action's own code: `jdx/mise-action` at the commit the workflow pins, its
// compiled entry point started by node with the step's inputs and environment
// as a runner hands them, in the newborn's checkout, then what the step left to
// the later steps (GITHUB_ENV and GITHUB_PATH) read as the runner reads them.
// The repo's mise.toml holds, beyond its pins, a postinstall hook, an [env]
// entry and a tool the job does not need; the job deploy runs nothing of the
// repo's code, so of all that only the pins may be read: plx, plx-ci and the
// node they run on come out installed, at the version the repo pins, and
// neither the hook nor the variable nor the other tool shows afterwards. The
// step of the job repo, run the same way, is the control: it runs the hook,
// exports the variable and installs the tool, which is what shows that the
// assertions can fail.
//
// What this does not stand in for: the runner's own program (it passes the
// inputs, orders the path and masks values), and a runner of the forge. It
// needs the network: the action's source from the forge, mise from its
// releases, and the tools.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { parse } from 'yaml';
import { born, builtVersion, close, open, put, sh, tryRun } from './helpers.ts';

/** The variable the repo's [env] sets, and the file its postinstall hook writes: what the job deploy must not run. */
const VARIABLE = 'PLX_DEPLOY_JOB_PROBE';

let here = '';
let repo = '';
let action = '';
let hook = '';
/** The step of the job deploy and of the job repo, as the rendered on_push.yml has them, with the action's commit. */
let steps: Record<'deploy' | 'repo', { uses: string; with?: Record<string, unknown>; env?: Record<string, string> }>;

before(async () => {
  here = await open('deploy-job');
  repo = await born(join(here, 'web'), ['repo-turbo'], { tenant: 'acme', ci_strategy: 'byom' });
  hook = join(here, 'hook-ran');
  // The repo's own code in its mise.toml: a hook that leaves a file, a variable, and a tool no job deploy needs.
  const file = join(repo, 'mise.toml');
  const toml = readFileSync(file, 'utf8');
  assert.match(toml, /^postinstall = "/m);
  writeFileSync(
    file,
    toml
      .replace(/^postinstall = "/m, `postinstall = "touch ${hook} && `)
      .replace(/^\[env\]\n/m, `[env]\n${VARIABLE} = "from the repo"\n`)
      .replace(/^hk = "latest"\n/m, 'hk = "latest"\njq = "1.7.1"\n'),
  );
  // A project for [monorepo].config_roots to match, as the apps of a real repo are: the job repo's step installs by them.
  put(repo, { 'packages/probe/package.json': { name: '@acme/probe', private: true } });
  await sh('mise', ['trust', repo], repo);
  const workflow = parse(readFileSync(join(repo, '.github', 'workflows', 'on_push.yml'), 'utf8'));
  const mise = (job: string) =>
    workflow.jobs[job].steps.find((step: { uses?: string }) => /jdx\/mise-action/.test(step.uses ?? ''));
  steps = { deploy: mise('deploy'), repo: mise('repo') };
  const sha = /@([0-9a-f]{40})$/.exec(steps.deploy.uses.split(' ')[0] ?? '')?.[1];
  assert.ok(sha, steps.deploy.uses);
  // The action's source at its pinned commit; its dist/ is committed.
  action = join(here, 'mise-action');
  mkdirSync(action);
  await sh('git', ['init', '-q'], action);
  await sh('git', ['fetch', '-q', '--depth', '1', 'https://github.com/jdx/mise-action.git', sha], action);
  await sh('git', ['checkout', '-q', 'FETCH_HEAD'], action);
});

after(close);

/** The one expression the steps' inputs hold: the forge's cache, which a runner of one's own does not use. */
const evaluated = (value: unknown): string => {
  if (typeof value !== 'string' || !value.includes('${{')) return String(value);
  assert.equal(value, "${{ runner.environment == 'github-hosted' }}", 'an expression this test does not know');
  return 'false';
};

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

interface After {
  /** What the step exported to the later steps: its variables, and the PATH they run with. */
  env: NodeJS.ProcessEnv;
  /** The tools the run installed into the data directory, by their directory names. */
  installed: string[];
}

/** The action run for a step, then what a later step finds. */
async function run(step: (typeof steps)['deploy'], name: string): Promise<After> {
  const dir = join(here, name);
  mkdirSync(dir, { recursive: true });
  const files = Object.fromEntries(['env', 'path', 'output', 'state'].map((file) => [file, join(dir, file)]));
  for (const file of Object.values(files)) writeFileSync(file, '');
  const inputs: Record<string, string> = {};
  const { inputs: declared } = parse(readFileSync(join(action, 'action.yml'), 'utf8'));
  for (const [input, { default: value }] of Object.entries<{ default?: unknown }>(declared))
    inputs[`INPUT_${input.toUpperCase()}`] = typeof value === 'string' && !value.includes('${{') ? value : '';
  for (const [input, value] of Object.entries(step.with ?? {}))
    inputs[`INPUT_${input.toUpperCase()}`] = evaluated(value);
  const env = {
    ...inputs,
    ...step.env,
    GITHUB_ACTIONS: 'true',
    CI: 'true',
    GITHUB_WORKSPACE: repo,
    RUNNER_TEMP: join(dir, 'temp'),
    RUNNER_TOOL_CACHE: join(dir, 'tool-cache'),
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
  mkdirSync(env.RUNNER_TEMP, { recursive: true });
  mkdirSync(env.RUNNER_TOOL_CACHE, { recursive: true });
  const ran = await tryRun('node', [join(action, 'dist', 'index.js')], repo, env);
  assert.ok(ran.ok, ran.output);
  const exported = entries(files.env as string);
  // The runner puts the lines of GITHUB_PATH in front, the last one first.
  const path = readFileSync(files.path as string, 'utf8')
    .split('\n')
    .filter(Boolean)
    .reverse();
  const next: NodeJS.ProcessEnv = { ...exported, PATH: [...path, process.env.PATH].join(':') };
  // What the run installed: the newborn's data directory holds nothing else, and the user's installs are linked beside it.
  const installs = join(here, 'mise-data', 'installs');
  return {
    env: next,
    installed: existsSync(installs) ? readdirSync(installs).filter((name) => !name.startsWith('.')) : [],
  };
}

/** What a later step prints for a shell command. */
const later = async (after: After, command: string) => (await sh('sh', ['-c', command], repo, after.env)).trim();

test('the job deploy’s mise step installs plx, plx-ci and node at the repo’s pins, and runs neither the repo’s hook nor its [env], nor installs its other tools', async () => {
  rmSync(hook, { force: true });
  const after = await run(steps.deploy, 'deploy');
  assert.ok(!existsSync(hook), 'the postinstall hook ran');
  assert.equal(await later(after, `echo "[$${VARIABLE}]"`), '[]', 'the [env] entry is exported');
  // Node may already be there, where the machine's own mise holds it: it is what plx runs on, so it is allowed to be.
  assert.deepEqual(
    after.installed.filter((tool) => tool !== 'node').sort(),
    ['npm-plexus-ms-cli', 'npm-plexus-ms-cli-ci'],
    'the job installed other than plx, plx-ci and node',
  );
  const version = builtVersion();
  assert.equal(await later(after, 'plx --version'), version);
  assert.equal(await later(after, 'plx-ci --version'), version);
});

test('the control: the job repo’s mise step, with no inputs of its own, runs the hook, exports the [env] entry and installs the other tool', async () => {
  rmSync(hook, { force: true });
  const after = await run(steps.repo, 'repo');
  assert.ok(existsSync(hook), 'the postinstall hook did not run');
  assert.equal(await later(after, `echo "[$${VARIABLE}]"`), '[from the repo]');
  assert.ok(after.installed.includes('jq'), `jq is not installed: ${after.installed}`);
});
