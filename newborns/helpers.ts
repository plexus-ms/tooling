// What the newborn tests share. A newborn is a repo or an app that `plx new`
// creates from the templates the built `plx` bundles, birth commands included,
// so that each test runs what a tenant runs on the first day: the tools are
// installed from the network, and `mise run verify` is the newborn's own.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

/** The `plx` this workspace builds, which bundles the templates (`dist/templates`). */
const PLX = join(import.meta.dirname, '..', 'packages', 'cli', 'dist', 'plx.js');

/**
 * The environment of the tools a test runs: a hook that runs this leaves
 * GIT_DIR and its siblings set, which would point a newborn's `git init`
 * at the pushing repository, so git's own list of them is removed.
 */
function cleanEnv(extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const local = execFileSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8' }).split('\n');
  const env = { ...process.env };
  for (const name of local) delete env[name];
  return { ...env, ...extra };
}

/** A command's outcome: what it printed, and whether it exited zero. */
export interface Ran {
  ok: boolean;
  output: string;
}

/**
 * How long one command of a newborn may run, in milliseconds. Generous, well
 * beyond what a working one takes: one still running then has hung (a prompt
 * nobody answers, a server that never exits), and `mise ship`, which depends on
 * these tests, would hang with it.
 */
export const LIMIT = 10 * 60_000;

/** Runs a command and returns what it printed; a failure, a command killed at its limit included, is returned, never thrown. */
export function tryRun(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = {}, limit = LIMIT): Ran {
  try {
    const out = execFileSync(command, args, {
      cwd,
      env: cleanEnv(env),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
      timeout: limit,
      killSignal: 'SIGKILL',
    });
    return { ok: true, output: out };
  } catch (error) {
    const e = error as { stdout?: string; stderr?: string; message: string; code?: string };
    const printed = `${e.stdout ?? ''}${e.stderr ?? ''}`;
    if (e.code === 'ETIMEDOUT')
      return { ok: false, output: `${command} timed out after ${limit} ms and was killed\n${printed}` };
    return { ok: false, output: printed || e.message };
  }
}

/** Runs a command that must succeed; its output goes with the error otherwise. */
export function sh(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = {}): string {
  const ran = tryRun(command, args, cwd, env);
  if (!ran.ok) throw new Error(`${command} ${args.join(' ')} failed in ${cwd}:\n${ran.output}`);
  return ran.output;
}

/** A scratch directory for one test file; `remove` deletes it, `KEEP=1` leaves it and says where. */
export function scratch(name: string) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `plx-newborn-${name}-`)));
  return {
    dir,
    remove: () => {
      if (process.env.KEEP) console.log(`kept: ${dir}`);
      else rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** The answers as `-a key=value` flags. */
const flags = (answers: Record<string, string>): string[] =>
  Object.entries(answers).flatMap(([key, value]) => ['-a', `${key}=${value}`]);

/** `plx new`: the unfailing form, whose output a test may read. */
export const plxNew = (
  dir: string,
  templates: string[],
  answers: Record<string, string>,
  env: NodeJS.ProcessEnv = {},
) => tryRun('node', [PLX, 'new', dir, ...templates, ...flags(answers)], tmpdir(), env);

/** `plx new` that must succeed. */
export function born(dir: string, templates: string[], answers: Record<string, string>, env: NodeJS.ProcessEnv = {}) {
  const ran = plxNew(dir, templates, answers, env);
  if (!ran.ok) throw new Error(`plx new ${templates.join(' ')} failed:\n${ran.output}`);
  return dir;
}

/** The newborn's own `mise run <task>`; extra arguments follow the task. */
export const mise = (dir: string, ...args: string[]) => tryRun('mise', ['run', ...args], dir);

/**
 * `mise run verify` in the newborn, which must pass, and the doctor of this
 * checkout's build over it: the newborn's own verify runs the doctor its
 * `mise.toml` pins, the version before this one, so what is about to be cut is
 * judged here.
 */
export function verify(dir: string, name: string, env: NodeJS.ProcessEnv = {}): void {
  const ran = tryRun('mise', ['run', 'verify'], dir, env);
  if (!ran.ok) throw new Error(`the newborn ${name} fails its own verify:\n${ran.output}`);
  const doctor = tryRun('node', [PLX, 'doctor'], dir, env);
  if (!doctor.ok) throw new Error(`the newborn ${name} fails the doctor of this checkout:\n${doctor.output}`);
}

/** Writes files below `root`, creating directories; a value that is no string is written as formatted JSON. */
export function put(root: string, files: Record<string, unknown>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`);
  }
}
