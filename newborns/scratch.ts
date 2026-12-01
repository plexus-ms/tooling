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
//   node newborns/scratch.ts <command> [args...]   runs the command with TMPDIR set to a run's own directory
import { execFileSync, spawn } from 'node:child_process';
import {
  accessSync,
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

/** Whether `path` is a run directory of `dir`, or lies in one. */
export const ours = (path: string | undefined, dir: string): boolean => !!path && path.startsWith(`${dir}${sep}`);

/** Whether a directory is still used by a process other than this one. */
export const used = (dir: string, paths = inUse()): boolean => paths.some((path) => inside(path, dir));

/** The file that marks a run's directory as kept (`KEEP=1`), for the user to remove. */
const KEPT = 'kept';

/** Marks a run's directory as kept: no run removes it. */
export const keep = (path: string): void => writeFileSync(join(path, KEPT), '');

/** Removes the run directories in `dir` whose owner is gone, which nothing uses and nobody kept; returns their names. */
export function sweep(dir: string): string[] {
  const paths = inUse();
  const removed: string[] = [];
  for (const name of readdirSync(dir)) {
    const owner = /^(\d+)(-\d+)?$/.exec(name)?.[1];
    if (!owner || alive(Number(owner))) continue;
    const path = join(dir, name);
    if (existsSync(join(path, KEPT)) || used(path, paths)) continue;
    rmSync(path, { recursive: true, force: true });
    removed.push(name);
  }
  return removed;
}

/** A new directory for the run `pid` owns, after removing what earlier runs left. */
export function claim(pid: number, dir = root()): string {
  sweep(dir);
  for (let n = 1; ; n++) {
    const path = join(dir, n === 1 ? String(pid) : `${pid}-${n}`);
    // Left by an earlier owner of the same pid, which is gone: removed unless it is used still.
    if (existsSync(path) && used(path)) continue;
    rmSync(path, { recursive: true, force: true });
    mkdirSync(path, { mode: 0o700 });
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
  // A terminal's Ctrl-C and mise's own signal reach the whole group, the command too; one sent to this process alone is passed on.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => child.kill(signal));
  child.on('error', (error) => {
    console.error(`${command}: ${error.message}`);
    release(dir);
    process.exit(127);
  });
  child.on('exit', async (code, signal) => {
    // An interrupted test file ends what it started within its grace (helpers.ts): it is given that, and a little more.
    for (const end = Date.now() + 15_000; used(dir) && Date.now() < end; )
      await new Promise((resolve) => setTimeout(resolve, 250));
    release(dir);
    process.exitCode = code ?? 128 + (signal ? os.signals[signal] : 0);
  });
}
