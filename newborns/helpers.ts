// What the newborn tests share. A newborn is a repo or an app that `plx new`
// creates from the templates the built `plx` bundles, birth commands included,
// so that each test runs what a tenant runs on the first day: the tools are
// installed from the network, and the newborn's own verbs are run.
//
// What is tested with what. Every `@plexus-ms` package a newborn installs
// (the `plx` and `plx-ci` its `mise.toml` pins, and the packages those need) is
// this workspace's own build, served by a registry of its own (registry.ts) to
// the installers that read the scope's registry setting; the libraries of the
// scope that are not built here, and every other package, come from npm. So the
// newborn's `plx doctor`, in its own `check`, is the plx being cut, and a
// version whose packages are not on npm yet is tested all the same; `pass`
// below asserts it of every newborn, whatever the machine has installed. `ship`
// stamps the manifests of the packages with one version in one commit; `open`
// fails if they differ, and the newborn's pins are that version, which `plx new`
// renders as the version it is.
//
// What is kept from the user's machine, and what is not. Scratch, so that a
// version that exists only in the registry of this run is cached and installed
// nowhere the user's mise looks: the npm configuration (the scope's registry)
// and the npm cache; mise's cache, state and data directories; and the
// system data directory mise reads the user's tools from (below, `seeFromUsers`:
// links to the user's version directories, with mise's own links and the files
// beside them in scratch, so that nothing is written in the user's). Every
// newborn is asserted to resolve plx, and plx-ci where pinned, to this run's
// install, byte for byte the build (`assertBuilt`). The pnpm cache directory
// is scratch for the commands this file starts (`plx new`'s birth commands, a
// lock refresh, `mise run`), through the environment. Not scratch: the pnpm
// that turbo starts inside a newborn's verbs, which turbo's strict
// environment keeps the variable from, and which writes npm's own metadata of
// the newborn's dependencies to the user's pnpm cache; the user's pnpm store,
// which is content-addressed, and corepack's cache. None of them receives a
// package built here: mise installs those, into scratch. Nothing is written to
// the user's `~/.npmrc` or mise configuration.
//
// Where. Every newborn lies in the run's directory of scratch.ts, which is on
// disk and on the filesystem of the user's pnpm store, so that pnpm hard-links
// a newborn's packages from that store (none of them built here: the
// registry passes those it does not hold to npm), and which everything the
// run starts gets as TMPDIR. `mise run e2e` makes it; a test file run by hand
// makes its own here, and removes it when it exits. Importing this file
// therefore claims a run's directory unless TMPDIR is one, and installs
// handlers for SIGINT, SIGTERM and SIGHUP (below, `running`).
//
// Remote cache. A newborn's verbs reach no Turbo remote cache unless its test
// names a server (PLX_TURBO_SHARED, PLX_TURBO_TRUSTED or the answer
// turbo_cache_host, read by repo-turbo's turbow): never one the user's shell
// names, and in CI no build fails for want of a trusted token.
//
// Time limit. A command that outlives LIMIT is killed with everything it
// started, its whole process group.
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { homedir, constants as osConstants, tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { PUBLISHED, pack } from './pack.ts';
import { type Registry, startRegistry } from './registry.ts';
import { claim, keep, onStoreFilesystem, ours, release, root, storeDir } from './scratch.ts';

/**
 * The process groups of the commands still running, each with its end. A
 * Ctrl-C reaches a test file and not its commands, as each leads a group of
 * its own: an interrupted test file hands the signal on to them, as a Ctrl-C
 * would have, waits up to GRACE for them to end, and kills what is left, so
 * that nothing runs on in the run's directory and keeps it from being removed.
 */
const running = new Map<number, Promise<unknown>>();
const GRACE = 10_000;
process.on('exit', () => {
  for (const pid of running.keys())
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {}
});
/** Counts a process group this file started otherwise than by `launch` (a server) among those an interrupted test file ends. */
export function adopt(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) return;
  running.set(pid, new Promise((resolve) => child.on('close', resolve)));
  child.on('exit', () => running.delete(pid));
}
// The signals this file was sent: a second of the same kind (a second Ctrl-C) ends it at once, killing what is left. A
// different one is not a second: node --test sends SIGTERM to a file it cancels, right after the Ctrl-C it got itself.
const interrupted = new Set<NodeJS.Signals>();
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const)
  process.on(signal, async () => {
    if (interrupted.has(signal)) process.exit(128 + osConstants.signals[signal]);
    const first = interrupted.size === 0;
    interrupted.add(signal);
    if (!first) return;
    for (const pid of running.keys())
      try {
        process.kill(-pid, signal);
      } catch {}
    const grace = new Promise((resolve) => setTimeout(resolve, GRACE).unref());
    await Promise.race([Promise.all(running.values()), grace]);
    process.exit(128 + osConstants.signals[signal]);
  });

if (!ours(process.env.TMPDIR, root())) {
  const dir = claim(process.pid);
  process.env.TMPDIR = dir;
  process.on('exit', () => release(dir));
}
/** The run's directory: what scratch.ts gave this file as TMPDIR, or what it claimed above. */
const RUN = process.env.TMPDIR as string;

const WORKSPACE = join(import.meta.dirname, '..');

/** The `plx` this workspace builds, which bundles the templates (`dist/templates`). */
const PLX = join(WORKSPACE, 'packages', 'cli', 'dist', 'plx.js');

/**
 * The environment of the tools a test runs: a hook that runs this leaves
 * GIT_DIR and its siblings set, which would point a newborn's `git init`
 * at the pushing repository, so git's own list of them is removed. A forced
 * run of this workspace (TURBO_FORCE) is this workspace's: a newborn's cache
 * is new anyway, and its tests read its hits and misses, so it is removed too.
 * In a terminal, node --test gives each test file FORCE_COLOR=1, and Turbo,
 * Next and Playwright then colour what the tests read as plain text, and tsc
 * reports its errors in another format; it is removed, so that a command
 * prints the same with a terminal and without.
 * NO_COLOR is not set in its place: Playwright gives each of its workers
 * FORCE_COLOR=1, and Node warns in every one of them that NO_COLOR is ignored.
 * A newborn's verbs run outside a job of the forge, where these tests run too,
 * unless a test says its command is one (GITHUB_ACTIONS=true): in a job a
 * newborn's build, e2e and publish read no local cache.
 */
function cleanEnv(extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const local = execFileSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8' }).split('\n');
  const env = { ...process.env };
  for (const name of [...local, 'TURBO_FORCE', 'FORCE_COLOR', 'GITHUB_ACTIONS']) delete env[name];
  return { ...env, ...world?.env, ...extra };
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

/** A command started leading a process group of its own: what it printed so far, the group's kill, and its end. */
export interface Launched {
  /** The command's process id, which leads the group; undefined where it could not start. */
  pid: number | undefined;
  output(): string;
  kill(): void;
  /** Its exit code once its output is closed; null where it was killed or could not start. */
  closed: Promise<number | null>;
}

/**
 * Starts a command in a process group of its own and collects what it prints;
 * the group is killed once the command exits, so that nothing it started
 * outlives it. A command that cannot start ends with the error as its output.
 */
export function launch(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Launched {
  const child = spawn(command, args, { cwd, env: cleanEnv(env), stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  let output = '';
  const collect = (chunk: Buffer) => {
    output += chunk;
  };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  const kill = () => {
    try {
      if (child.pid) process.kill(-child.pid, 'SIGKILL');
    } catch {}
    if (child.pid) running.delete(child.pid);
  };
  child.on('exit', kill);
  const closed = new Promise<number | null>((resolve) => {
    child.on('error', (error) => {
      output = error.message;
      resolve(null);
    });
    child.on('close', resolve);
  });
  if (child.pid) running.set(child.pid, closed);
  return { pid: child.pid, output: () => output, kill, closed };
}

/**
 * Runs a command and returns what it printed; a failure, a command killed at
 * its limit included, is returned, never thrown. The command leads a process
 * group of its own, which is killed at the limit and when the command is done,
 * so that nothing it started outlives it.
 */
export async function tryRun(
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv = {},
  limit = LIMIT,
): Promise<Ran> {
  const run = launch(command, args, cwd, env);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    run.kill();
  }, limit);
  const code = await run.closed;
  clearTimeout(timer);
  if (timedOut) return { ok: false, output: `${command} timed out after ${limit} ms and was killed\n${run.output()}` };
  return { ok: code === 0, output: run.output() };
}

/** git with an identity and no signing, as a newborn has neither; unfailing, as `tryRun` is. */
export const git = (dir: string, ...args: string[]) =>
  tryRun(
    'git',
    ['-c', 'commit.gpgsign=false', '-c', 'user.name=newborn', '-c', 'user.email=newborn@example.invalid', ...args],
    dir,
  );

/** Runs a command that must succeed; its output goes with the error otherwise. */
export async function sh(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = {}): Promise<string> {
  const ran = await tryRun(command, args, cwd, env);
  if (!ran.ok) throw new Error(`${command} ${args.join(' ')} failed in ${cwd}:\n${ran.output}`);
  return ran.output;
}

// ── the world of one test file ───────────────────────────────────────────────
interface World {
  dir: string;
  env: NodeJS.ProcessEnv;
  registry?: Registry;
}
let world: World | undefined;

/**
 * The version of the packages this workspace publishes; throws, saying which,
 * if one differs, since a newborn, which pins the version of the plx that
 * creates it, would then pin a plx this workspace does not serve.
 */
export function builtVersion(workspace = WORKSPACE): string {
  const versions = PUBLISHED.map((name) => {
    const manifest = JSON.parse(readFileSync(join(workspace, 'packages', name, 'package.json'), 'utf8'));
    return [`@plexus-ms/${name}`, manifest.version as string] as const;
  });
  const [first, ...rest] = versions;
  const version = first?.[1] ?? '';
  for (const [name, other] of rest)
    if (other !== version)
      throw new Error(`${name} is ${other} and ${first?.[0]} is ${version}: ship stamps them alike`);
  return version;
}

/**
 * A data directory for mise to read as the system's: the installs of the
 * user's own mise but for the `@plexus-ms` packages, so that every other tool a
 * newborn needs is found, and the packages that the registry serves are
 * installed anew, from it. Where mise holds the pinned version of one already
 * it never asks the registry, and the newborn would run the user's plx and not
 * the build.
 *
 * mise keeps its own links inside each tool's directory (`global`, and the
 * aliases `latest` and `1`) and rewrites or deletes them as it runs, so a tool
 * directory is never the user's: each is a real directory here, holding links
 * to the user's version directories, the aliases as they are, and a copy of
 * the small files, and no `global`, which mise makes itself. A newborn's mise
 * then writes in scratch only. A data directory with no installs links nothing.
 */
function seeFromUsers(dir: string, data?: string): string {
  const users = join(
    data ?? process.env.MISE_DATA_DIR ?? join(process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'), 'mise'),
    'installs',
  );
  const system = join(dir, 'mise-system');
  mkdirSync(join(system, 'installs'), { recursive: true });
  const names = (path: string) => (existsSync(path) ? readdirSync(path) : []);
  for (const tool of names(users).filter((name) => !name.startsWith('npm-plexus-ms-'))) {
    const from = join(users, tool);
    const to = join(system, 'installs', tool);
    if (!lstatSync(from).isDirectory()) continue;
    mkdirSync(to);
    for (const entry of names(from).filter((name) => name !== 'global')) {
      const path = join(from, entry);
      const st = lstatSync(path);
      if (st.isSymbolicLink()) symlinkSync(readlinkSync(path), join(to, entry));
      else if (st.isDirectory()) symlinkSync(path, join(to, entry));
      else copyFileSync(path, join(to, entry));
    }
  }
  return system;
}

/**
 * Opens the world of a test file: a scratch directory, and unless
 * NEWBORN_LOCAL_REGISTRY=0 a registry of the workspace's own packages (switched
 * off, a newborn installs from npm, which is how the check is shown to be able
 * to fail on a version npm does not have). Returns the scratch directory.
 */
export async function open(name: string, options: { users?: string; registry?: boolean } = {}): Promise<string> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `plx-newborn-${name}-`)));
  const env: NodeJS.ProcessEnv = {
    NPM_CONFIG_CACHE: join(dir, 'npm-cache'),
    // pnpm reads its cache directory from the environment, not from an npmrc (pnpm 11); its metadata cache is keyed by the registry's address.
    pnpm_config_cache_dir: join(dir, 'pnpm-cache'),
    MISE_CACHE_DIR: join(dir, 'mise-cache'),
    MISE_STATE_DIR: join(dir, 'mise-state'),
    MISE_DATA_DIR: join(dir, 'mise-data'),
    MISE_SYSTEM_DATA_DIR: seeFromUsers(dir, options.users),
    PLX_TURBO_SHARED: '',
    PLX_TURBO_TRUSTED: '',
  };
  world = { dir, env };
  try {
    const rc: string[] = [];
    if (options.registry !== false && process.env.NEWBORN_LOCAL_REGISTRY !== '0') {
      builtVersion();
      // The mise task packs once for every file of a run; a file run alone packs for itself.
      const tarballs = process.env.NEWBORN_TARBALLS ?? join(dir, 'tarballs');
      if (!process.env.NEWBORN_TARBALLS) pack(tarballs);
      world.registry = await startRegistry(tarballs);
      rc.push(`@plexus-ms:registry=${world.registry.url}`);
    }
    if (rc.length > 0) {
      const npmrc = join(dir, 'npmrc');
      writeFileSync(npmrc, `${rc.join('\n')}\n`);
      env.NPM_CONFIG_USERCONFIG = npmrc;
    }
  } catch (error) {
    await close();
    throw error;
  }
  return dir;
}

/**
 * Stops the registry and removes the scratch directory; `KEEP=1` leaves the
 * directory and says where, and marks the run's directory as kept, so that
 * neither this run nor a later one removes it: that is the user's to do.
 */
export async function close(): Promise<void> {
  const open = world;
  world = undefined;
  if (!open) return;
  await open.registry?.stop();
  if (process.env.KEEP) {
    keep(RUN);
    console.log(`kept: ${open.dir}`);
  } else rmSync(open.dir, { recursive: true, force: true });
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

/**
 * Whether pnpm warned that it could not hard-link from `store`, or a store
 * below it, and copied into one of the filesystem's own. A store the user
 * configured elsewhere (`store-dir`) is not this one, and its warning fails
 * nothing.
 */
export function warnsOfStore(output: string, store: string): boolean {
  for (const [, named = ''] of output.matchAll(
    /The store at (\S+) is not used because packages cannot be hard linked/g,
  ))
    if (named === store || named.startsWith(`${store}${sep}`)) return true;
  return false;
}

/** `plx new` that must succeed. */
export async function born(
  dir: string,
  templates: string[],
  answers: Record<string, string>,
  env: NodeJS.ProcessEnv = {},
): Promise<string> {
  const ran = await plxNew(dir, templates, answers, env);
  if (!ran.ok) throw new Error(`plx new ${templates.join(' ')} failed:\n${ran.output}`);
  // pnpm's warning when it copies into a store of the filesystem's own: never for the store the run was placed beside.
  if (onStoreFilesystem(dir) && warnsOfStore(ran.output, storeDir()))
    throw new Error(`plx new ${templates.join(' ')}: pnpm does not hard-link from the user's store:\n${ran.output}`);
  return dir;
}

/**
 * The `stack` template writes `production.yaml` and `staging.yaml` by name while the repo declares no environment,
 * so a newborn with a stack fails `PLX-Stack/FileNamesDeclared`: the repos that must pass the doctor declare the
 * two names. The stack template is to render the files from the declaration, which removes this.
 */
export const STACK_FILE_ENVIRONMENTS = '{staging: {promotes_from: main}, production: {promotes_from: staging}}';

/**
 * The stacks of a newborn app repo, each created by `plx new` from the template `stack` with its profile and the
 * apps it runs: at stack/ where one is given, which needs the answer `repo` in the root marker, else each at
 * stacks/<name>/.
 */
export async function bornStacks(
  repo: string,
  stacks: Record<string, { profile: 'stateless' | 'stateful'; apps: string[] }>,
): Promise<void> {
  const entries = Object.entries(stacks);
  for (const [name, { profile, apps }] of entries)
    await born(join(repo, ...(entries.length === 1 ? ['stack'] : ['stacks', name])), ['stack'], {
      profile,
      apps: apps.join(','),
    });
}

/** The newborn's own `mise run <task>`; extra arguments follow the task. */
export const mise = (dir: string, ...args: string[]) => tryRun('mise', ['run', ...args], dir);

/** The lockfile predates workspace packages added to a newborn; a frozen install (CI=true) would refuse it. */
export const relock = (dir: string) => sh('mise', ['exec', '--', 'pnpm', 'install', '--lockfile-only'], dir);

/** The tools a newborn's `mise.toml` may pin from the packages built here, with the file of the build each one is. */
const BUILT = [
  { tool: 'plx', pkg: 'cli', file: 'plx.js' },
  { tool: 'plx-ci', pkg: 'cli-ci', file: 'plx-ci.js' },
];

/**
 * The `plx` (and `plx-ci`, where the newborn pins it) the newborn's mise
 * resolves is the build: installed in this run's scratch data directory, and
 * the same bytes as `dist/` of this workspace. Where mise already holds the
 * pinned version elsewhere it never asks the registry, so this is checked in
 * every newborn.
 */
export async function assertBuilt(dir: string): Promise<void> {
  if (!world?.registry) return;
  const pinned = readFileSync(join(dir, 'mise.toml'), 'utf8');
  for (const { tool, pkg, file } of BUILT) {
    if (!pinned.includes(`"npm:@plexus-ms/${pkg}"`)) continue;
    const which = await tryRun('mise', ['which', tool], dir);
    if (!which.ok) throw new Error(`mise cannot find ${tool} in the newborn ${dir}:\n${which.output}`);
    const real = realpathSync(which.output.trim());
    if (!real.startsWith(`${world.dir}${sep}`))
      throw new Error(
        `${tool} of the newborn ${dir} is ${real}, not an install of this run in ${world.dir}: mise found one installed already, and never asked the registry`,
      );
    // `.bin/<tool>` of the package's own install, which holds the package beside it.
    const installed = join(dirname(real), '..', '@plexus-ms', pkg, 'dist', file);
    const built = join(WORKSPACE, 'packages', pkg, 'dist', file);
    const sum = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
    if (sum(installed) !== sum(built))
      throw new Error(`${tool} of the newborn ${dir} is ${installed}, which is not the build ${built}`);
  }
}

/** `mise run <task>` in the newborn, which must pass: the built tools, then the task. */
export async function pass(dir: string, name: string, task: string, env: NodeJS.ProcessEnv = {}): Promise<void> {
  await assertBuilt(dir);
  const ran = await tryRun('mise', ['run', task], dir, env);
  if (!ran.ok) throw new Error(`the newborn ${name} fails its own ${task}:\n${ran.output}`);
}

/** Writes files below `root`, creating directories; a value that is neither a string nor bytes is written as formatted JSON. */
export function put(root: string, files: Record<string, unknown>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    const raw = typeof content === 'string' || content instanceof Uint8Array;
    writeFileSync(join(root, path), raw ? content : `${JSON.stringify(content, null, 2)}\n`);
  }
}

/** A TCP port on loopback that nothing listens on at the time of asking. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() =>
        address && typeof address === 'object' ? resolve(address.port) : reject(new Error('no port')),
      );
    });
  });
}

/** A server a test started, and its stop. */
export interface Started {
  stop(): Promise<void>;
}

/**
 * Starts a long-running command, a server, leading a process group of its
 * own, and resolves once `ready` answers true; rejects with what the command
 * printed when it exits first or LIMIT passes. `stop` kills the whole group.
 */
export async function start(
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  ready: () => Promise<boolean>,
): Promise<Started> {
  const run = launch(command, args, cwd, env);
  let gone = false;
  void run.closed.then(() => {
    gone = true;
  });
  const stop = async () => {
    run.kill();
    await run.closed;
  };
  try {
    await until(`${command} ready`, async () => {
      if (gone) throw new Error(`${command} exited`);
      return ready().catch(() => false);
    });
    return { stop };
  } catch {
    await stop();
    throw new Error(
      `${command} ${args.join(' ')} ${gone ? 'exited' : 'never became ready'} in ${cwd}:\n${run.output()}`,
    );
  }
}

/**
 * Resolves once `check` answers true, asking every 200 ms; rejects, naming
 * `what`, once `limit` milliseconds have passed. A check that throws ends the
 * wait with its error.
 */
export async function until(what: string, check: () => boolean | Promise<boolean>, limit = LIMIT): Promise<void> {
  for (const end = Date.now() + limit; Date.now() < end; ) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`${what}: not within ${limit} ms`);
}
