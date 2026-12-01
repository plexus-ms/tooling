// Where the tests of this repo put what they create: a directory of the run's
// own, which every command of the run gets as TMPDIR, so that the tools they
// start (Playwright's profiles, hk's packages, the test database, Node's
// compile cache) put theirs there too. The mise tasks `e2e` and `test` run
// their tests through this file; a newborn test file run by hand claims one for
// itself in helpers.ts.
//
// Where. On disk, on the filesystem of the user's pnpm store, where pnpm then
// hard-links a newborn's packages from (on another filesystem it falls back to
// a store of that filesystem's, in a memory-backed /tmp a copy of every package
// in memory), and short: a test database's socket lies below it, three
// directories down, and a socket's path holds 107 bytes (103 on macOS). /tmp
// where it is all that, else /var/tmp, else what the system names; in each, a
// directory of the user's (`plx-<uid>`, which nobody else may own or replace),
// and in it one per run, named by the process that owns it.
//
// Leftovers. A run that is interrupted leaves its directory, and on disk
// nothing clears it at a reboot: so a run first removes those of earlier runs
// whose owner is gone and which no live process of the user's still uses (its
// working directory, or the TMPDIR it was started with, lies inside), and
// removes its own when it ends, interrupted or not, unless a process it started
// outlives it, in which case the next run does. A directory a run kept for
// inspection (KEEP=1, helpers.ts) is the user's to remove.
//
// Owners. A run's directory carries its owner's pid, pid namespace and start
// time (OWNER). Only a run of the same pid namespace judges it, as only there
// do the pid and /proc mean the same process: one of another namespace sharing
// the directory (a toolbox, a container with it mounted) is left alone, as is
// one with no mark. Its owner is gone when no process has the pid, or the one
// that has it started at another time. Without /proc (macOS) there is one
// namespace and no start time: the owner is gone when no process has the pid.
//
// The command's TMPDIR is the run's directory, whatever the caller's was. A
// first SIGINT, SIGTERM or SIGHUP is passed on to the command and waited out; a
// second of the same kills the command and ends the run at once.
//
//   node newborns/scratch.ts <command> [args...]   runs the command with TMPDIR set to a run's own directory
import { execFileSync, spawn } from 'node:child_process';
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, constants as os, tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';

/** The magic numbers of Linux's memory-backed filesystems, tmpfs and ramfs, as statfs reports them. */
const MEMORY = [0x01021994, 0x858458f6];

/** A directory a run's directory may lie in: its device, and whether it lives in memory. */
export interface Place {
  path: string;
  dev: number;
  memory: boolean;
}

/** Where pnpm keeps its store by default (pnpm.io/settings/store#storedir); a store configured elsewhere is not read. */
export function storeDir(env: NodeJS.ProcessEnv = process.env, platform = process.platform): string {
  if (env.PNPM_HOME) return join(env.PNPM_HOME, 'store');
  if (env.XDG_DATA_HOME) return join(env.XDG_DATA_HOME, 'pnpm', 'store');
  if (platform === 'darwin') return join(homedir(), 'Library', 'pnpm', 'store');
  return join(homedir(), '.local', 'share', 'pnpm', 'store');
}

/** The device of a path, or of its nearest ancestor that exists. */
function deviceOf(path: string): number {
  for (let at = path; ; at = dirname(at)) {
    if (existsSync(at)) return statSync(at).dev;
    if (dirname(at) === at) return statSync(at).dev;
  }
}

/** Whether a path lies on the filesystem of the user's pnpm store, where pnpm hard-links from that store. */
export const onStoreFilesystem = (path: string): boolean => deviceOf(path) === deviceOf(storeDir());

/** The first place on the store's device and on disk; else the first on disk; else the last, the system's. */
export function pick(places: Place[], storeDev: number): string {
  const onDisk = places.filter((place) => !place.memory);
  const chosen = onDisk.find((place) => place.dev === storeDev) ?? onDisk[0] ?? places.at(-1);
  if (!chosen) throw new Error('no place for the tests to write in');
  return chosen.path;
}

/** The directory the user's run directories lie in, created if need be and refused if anyone else owns it or it is a link. */
export function root(): string {
  const places: Place[] = [];
  for (const path of ['/tmp', '/var/tmp', tmpdir()]) {
    try {
      accessSync(path, constants.W_OK | constants.X_OK);
      const real = realpathSync(path);
      places.push({ path: real, dev: statSync(real).dev, memory: MEMORY.includes(statfsSync(real).type) });
    } catch {}
  }
  const uid = process.getuid?.() ?? 0;
  const dir = join(pick(places, deviceOf(storeDir())), `plx-${uid}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.uid !== uid)
    throw new Error(`${dir} is not a directory of this user's: the tests will not write in it, remove it`);
  if (st.mode & 0o077) chmodSync(dir, 0o700);
  return dir;
}

/** Whether a process lives; one of another user's counts. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const inside = (path: string, dir: string) => path === dir || path.startsWith(`${dir}${sep}`);

/**
 * The places the user's processes but this one work in: each one's working
 * directory and the TMPDIR it was started with, from /proc on Linux; elsewhere
 * the working directories lsof names, if it can.
 */
function inUse(): string[] {
  const paths: string[] = [];
  if (existsSync('/proc/self/environ')) {
    for (const pid of readdirSync('/proc').filter((name) => /^\d+$/.test(name))) {
      if (Number(pid) === process.pid) continue;
      try {
        paths.push(readlinkSync(`/proc/${pid}/cwd`));
      } catch {}
      try {
        const tmp = readFileSync(`/proc/${pid}/environ`, 'latin1')
          .split('\0')
          .find((entry) => entry.startsWith('TMPDIR='));
        if (tmp) paths.push(tmp.slice('TMPDIR='.length));
      } catch {}
    }
    return paths;
  }
  try {
    const listed = execFileSync('lsof', ['-a', '-u', String(process.getuid?.()), '-d', 'cwd', '-Fpn'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let pid = 0;
    for (const line of listed.split('\n')) {
      if (line.startsWith('p')) pid = Number(line.slice(1));
      else if (line.startsWith('n') && pid !== process.pid) paths.push(line.slice(1));
    }
  } catch {}
  return paths;
}

/** Whether `path` is a run directory of `dir`: one that is there, right below it. */
export const ours = (path: string | undefined, dir: string): boolean =>
  !!path && dirname(path) === dir && existsSync(path) && statSync(path).isDirectory();

/** Whether a directory is still used by a process other than this one. */
export const used = (dir: string, paths = inUse()): boolean => paths.some((path) => inside(path, dir));

/** The file that marks a run's directory as kept (`KEEP=1`), for the user to remove. */
const KEPT = 'kept';

/** Marks a run's directory as kept: no run removes it. */
export const keep = (path: string): void => writeFileSync(join(path, KEPT), '');

/** The file in a run's directory that names its owner. */
const OWNER = 'owner';

/** This process's pid namespace, as /proc names it; empty without /proc. */
const namespace = (): string => {
  try {
    return readlinkSync('/proc/self/ns/pid');
  } catch {
    return '';
  }
};

/** When a process started, in clock ticks since boot (field 22 of /proc/<pid>/stat); empty without /proc or the process. */
function startOf(pid: number): string {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? '';
  } catch {
    return '';
  }
}

/** Marks a run's directory as owned by `pid`, of this pid namespace, started when it did; `as` changes a part (for tests). */
export function mark(path: string, pid: number, as: { ns?: string; start?: string } = {}): void {
  writeFileSync(
    join(path, OWNER),
    `${JSON.stringify({ pid, ns: as.ns ?? namespace(), start: as.start ?? startOf(pid) })}\n`,
  );
}

/** Whether the owner a run's directory names is gone; false where it cannot be told (no mark, another namespace). */
function ownerGone(path: string): boolean {
  let owner: { pid?: unknown; ns?: unknown; start?: unknown };
  try {
    owner = JSON.parse(readFileSync(join(path, OWNER), 'utf8'));
  } catch {
    return false;
  }
  if (typeof owner.pid !== 'number' || owner.ns !== namespace()) return false;
  return !alive(owner.pid) || startOf(owner.pid) !== owner.start;
}

/** Removes the run directories in `dir` whose owner is gone, which nothing uses and nobody kept; returns their names. */
export function sweep(dir: string): string[] {
  const paths = inUse();
  const removed: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (existsSync(join(path, KEPT)) || !ownerGone(path) || used(path, paths)) continue;
    rmSync(path, { recursive: true, force: true });
    removed.push(name);
  }
  return removed;
}

/** A new directory for the run `pid` owns, after removing what earlier runs left; never one that is there. */
export function claim(pid: number, dir = root()): string {
  sweep(dir);
  for (let n = 1; ; n++) {
    const path = join(dir, n === 1 ? String(pid) : `${pid}-${n}`);
    if (existsSync(path)) continue;
    mkdirSync(path, { mode: 0o700 });
    mark(path, pid);
    return path;
  }
}

/** Removes a run's directory unless it is kept or a process other than this one still uses it. */
export function release(path: string): void {
  if (!existsSync(join(path, KEPT)) && !used(path)) rmSync(path, { recursive: true, force: true });
}

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2);
  if (!command) throw new Error('usage: node newborns/scratch.ts <command> [args...]');
  const dir = claim(process.pid);
  const child = spawn(command, args, { stdio: 'inherit', env: { ...process.env, TMPDIR: dir } });
  // A terminal's Ctrl-C reaches the command too; passing it on as well does no harm (node --test and Turbo end as gracefully
  // after two), and one sent to this process alone reaches the command. A second of the same kind ends the run at once.
  const seen = new Set<NodeJS.Signals>();
  let hurry = false;
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const)
    process.on(signal, () => {
      if (seen.has(signal)) {
        hurry = true;
        child.kill('SIGKILL');
      } else child.kill(signal);
      seen.add(signal);
    });
  child.on('error', (error) => {
    console.error(`${command}: ${error.message}`);
    release(dir);
    process.exit(127);
  });
  child.on('exit', async (code, signal) => {
    // An interrupted test file ends what it started within its grace (helpers.ts): it is given that, and a little more.
    // After a second signal, only the moment the killed processes take to go.
    for (const start = Date.now(); used(dir) && Date.now() < start + (hurry ? 2000 : 15_000); )
      await new Promise((resolve) => setTimeout(resolve, 250));
    release(dir);
    // Ended by a signal: the first this run was sent, which a second only hurried.
    const by = [...seen][0] ?? signal;
    process.exitCode = code ?? 128 + (by ? os.signals[by] : 0);
  });
}
