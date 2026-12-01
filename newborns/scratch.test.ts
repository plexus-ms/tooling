import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { claim, keep, mark, ours, pick, root, storeDir, sweep } from './scratch.ts';

const SCRATCH = join(import.meta.dirname, 'scratch.ts');

/** A process id that was a process's and is no longer. */
const gone = (): number => spawnSync('true').pid as number;

/** Starts a command that waits, with its own process group, and resolves with it once it has printed its first line. */
function waiting(command: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) {
  const child = spawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'inherit'], detached: true });
  let output = '';
  const closed = new Promise<number | null>((resolve) =>
    child.on('close', (code, signal) => resolve(code ?? (signal ? -1 : null))),
  );
  const line = new Promise<string>((resolve) =>
    child.stdout.on('data', (chunk) => {
      output += chunk;
      if (output.includes('\n')) resolve(output.split('\n')[0] ?? '');
    }),
  );
  return { child, line, closed, group: () => process.kill(-(child.pid as number), 'SIGKILL') };
}

test('a run lies on disk, on the filesystem of the pnpm store, else on disk, else where the system says', () => {
  const tmp = { path: '/tmp', dev: 1, memory: true };
  const varTmp = { path: '/var/tmp', dev: 2, memory: false };
  const other = { path: '/scratch', dev: 3, memory: false };
  assert.equal(pick([tmp, varTmp, other], 2), '/var/tmp');
  assert.equal(pick([tmp, other, varTmp], 2), '/var/tmp', 'the store’s filesystem first');
  assert.equal(pick([{ ...tmp, memory: false, dev: 2 }, varTmp], 2), '/tmp');
  assert.equal(pick([tmp, other, varTmp], 9), '/scratch', 'without the store’s, the first on disk');
  assert.equal(pick([tmp], 9), '/tmp', 'with nothing on disk, the system’s');
});

test('the pnpm store is where pnpm’s documentation says it is by default', () => {
  assert.equal(storeDir({ PNPM_HOME: '/p' }, 'linux'), '/p/store');
  assert.equal(storeDir({ XDG_DATA_HOME: '/x' }, 'linux'), '/x/pnpm/store');
  assert.match(storeDir({}, 'darwin'), /\/Library\/pnpm\/store$/);
  assert.match(storeDir({}, 'linux'), /\/\.local\/share\/pnpm\/store$/);
});

test('what an earlier run of this pid namespace left is removed when its owner is gone or its pid is another process’s now, nothing uses it and nobody kept it, and nothing else', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'plx-sweep-'));
  /** A run's directory; with the mark of its owner, as claim writes it, unless `owner` is null, or with the parts given changed. */
  const make = (name: string, owner: { ns?: string; start?: string } | null = {}) => {
    mkdirSync(join(dir, name, 'deep'), { recursive: true });
    writeFileSync(join(dir, name, 'deep', 'file'), '');
    if (owner) mark(join(dir, name), Number(/^\d+/.exec(name)?.[0]), owner);
    return join(dir, name);
  };
  const [left, byCwd, byTmp, again, kept, foreign, unmarked] = [gone(), gone(), gone(), gone(), gone(), gone(), gone()];
  make(String(left));
  make(`${again}-2`);
  keep(make(String(kept)));
  make(String(process.pid));
  // An earlier owner of this process's pid, which started at another time.
  make(`${process.pid}-2`, { start: 'earlier' });
  // A run of another pid namespace sharing the directory, whose processes this one cannot see.
  make(String(foreign), { ns: 'pid:[1]' });
  make(String(unmarked), null);
  make('not-a-run', null);
  // A process that outlives its run still works in the run's directory, or was started with it as TMPDIR.
  const inCwd = waiting('sh', ['-c', 'echo up; exec sleep 30'], { cwd: make(String(byCwd)) });
  const inTmp = waiting('sh', ['-c', 'echo up; exec sleep 30'], {
    env: { ...process.env, TMPDIR: join(make(String(byTmp)), 'deep') },
  });
  try {
    await Promise.all([inCwd.line, inTmp.line]);
    assert.deepEqual(sweep(dir).sort(), [String(left), `${again}-2`, `${process.pid}-2`].sort());
    assert.deepEqual(
      readdirSync(dir).sort(),
      [
        String(byCwd),
        String(byTmp),
        String(kept),
        String(foreign),
        String(unmarked),
        'not-a-run',
        String(process.pid),
      ].sort(),
    );
  } finally {
    inCwd.group();
    inTmp.group();
    await Promise.all([inCwd.closed, inTmp.closed]);
  }
  assert.deepEqual(sweep(dir).sort(), [String(byCwd), String(byTmp)].sort(), 'once they are gone');
  rmSync(dir, { recursive: true, force: true });
});

test('a run never takes a directory that is there, least of all one an earlier owner of its pid kept', () => {
  const dir = mkdtempSync(join(tmpdir(), 'plx-claim-'));
  const earlier = join(dir, String(process.pid));
  mkdirSync(earlier);
  writeFileSync(join(earlier, 'file'), '');
  mark(earlier, process.pid, { start: 'earlier' });
  keep(earlier);
  try {
    assert.equal(claim(process.pid, dir), join(dir, `${process.pid}-2`));
    assert.equal(existsSync(join(earlier, 'file')), true, 'what the user kept is there');
    assert.equal(claim(process.pid, dir), join(dir, `${process.pid}-3`), 'and the next, past the one taken');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the user’s directory is the user’s alone: one that others may write in is made private again', () => {
  chmodSync(root(), 0o777);
  assert.equal(statSync(root()).mode & 0o777, 0o700);
});

test('a TMPDIR is a run’s only when it is a directory right below the user’s directory', () => {
  const dir = mkdtempSync(join(tmpdir(), 'plx-ours-'));
  mkdirSync(join(dir, '123', 'sub'), { recursive: true });
  try {
    assert.equal(ours(join(dir, '123'), dir), true);
    assert.equal(ours(join(dir, '123', 'sub'), dir), false, 'not one inside a run’s');
    assert.equal(ours(join(dir, '456'), dir), false, 'not one of a run that is gone');
    assert.equal(ours(undefined, dir), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a command run through scratch.ts gets a directory of its own on disk as TMPDIR, removed when it ends', () => {
  const ran = spawnSync(process.execPath, [SCRATCH, 'sh', '-c', 'echo "$TMPDIR"; touch "$TMPDIR/file"'], {
    encoding: 'utf8',
  });
  assert.equal(ran.status, 0, ran.stderr);
  const dir = ran.stdout.trim();
  assert.ok(dir.startsWith(`${root()}/`), dir);
  assert.equal(existsSync(dir), false);
  assert.equal([0x01021994, 0x858458f6].includes(statfsSync(root()).type), false, 'not in memory');
  assert.equal(
    spawnSync(process.execPath, [SCRATCH, 'sh', '-c', 'exit 3']).status,
    3,
    'its exit code is the command’s',
  );
});

test('an interrupted run removes its directory; one killed outright leaves it, and the next run removes it', async () => {
  const interrupted = waiting(process.execPath, [SCRATCH, 'sh', '-c', 'echo "$TMPDIR"; exec sleep 30']);
  const first = await interrupted.line;
  process.kill(-(interrupted.child.pid as number), 'SIGINT');
  assert.equal(await interrupted.closed, 130);
  assert.equal(existsSync(first), false);

  const killed = waiting(process.execPath, [SCRATCH, 'sh', '-c', 'echo "$TMPDIR"; exec sleep 30']);
  const second = await killed.line;
  killed.group();
  await killed.closed;
  assert.equal(existsSync(second), true, 'nothing removes it at once');
  assert.equal(spawnSync(process.execPath, [SCRATCH, 'true']).status, 0);
  assert.equal(existsSync(second), false, 'the next run did');
});

test('a second Ctrl-C ends a run at once, whatever its command does with the first', async () => {
  const run = waiting(process.execPath, [
    SCRATCH,
    process.execPath,
    '-e',
    "process.on('SIGINT', () => {}); console.log(process.env.TMPDIR); setInterval(() => {}, 1000)",
  ]);
  const dir = await run.line;
  const started = Date.now();
  process.kill(-(run.child.pid as number), 'SIGINT');
  await new Promise((resolve) => setTimeout(resolve, 300));
  process.kill(-(run.child.pid as number), 'SIGINT');
  const late = setTimeout(() => run.group(), 10_000);
  try {
    assert.equal(await run.closed, 130);
  } finally {
    clearTimeout(late);
  }
  assert.ok(Date.now() - started < 5000, `${Date.now() - started} ms`);
  assert.equal(existsSync(dir), false);
});

test('a run waits for a process its command left behind, when that ends soon, and then removes its directory', () => {
  const ran = spawnSync(
    process.execPath,
    [
      SCRATCH,
      process.execPath,
      '-e',
      "require('node:child_process').spawn('sleep', ['1'], { detached: true, stdio: 'ignore' }).unref(); console.log(process.env.TMPDIR)",
    ],
    { encoding: 'utf8' },
  );
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(existsSync(ran.stdout.trim()), false);
});
