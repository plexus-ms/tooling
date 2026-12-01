import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { keep, pick, root, storeDir, sweep } from './scratch.ts';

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

test('what an earlier run left is removed when its owner is gone, nothing uses it and nobody kept it, and nothing else', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'plx-sweep-'));
  const make = (name: string) => {
    mkdirSync(join(dir, name, 'deep'), { recursive: true });
    writeFileSync(join(dir, name, 'deep', 'file'), '');
    return join(dir, name);
  };
  const left = gone();
  const [byCwd, byTmp, again, kept] = [gone(), gone(), gone(), gone()];
  make(String(left));
  make(`${again}-2`);
  keep(make(String(kept)));
  make(String(process.pid));
  make('not-a-run');
  // A process that outlives its run still works in the run's directory, or was started with it as TMPDIR.
  const inCwd = waiting('sh', ['-c', 'echo up; exec sleep 30'], { cwd: make(String(byCwd)) });
  const inTmp = waiting('sh', ['-c', 'echo up; exec sleep 30'], {
    env: { ...process.env, TMPDIR: join(make(String(byTmp)), 'deep') },
  });
  try {
    await Promise.all([inCwd.line, inTmp.line]);
    assert.deepEqual(sweep(dir).sort(), [String(left), `${again}-2`].sort());
    assert.deepEqual(
      readdirSync(dir).sort(),
      [String(byCwd), String(byTmp), String(kept), 'not-a-run', String(process.pid)].sort(),
    );
  } finally {
    inCwd.group();
    inTmp.group();
    await Promise.all([inCwd.closed, inTmp.closed]);
  }
  assert.deepEqual(sweep(dir).sort(), [String(byCwd), String(byTmp)].sort(), 'once they are gone');
  rmSync(dir, { recursive: true, force: true });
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

test('a run whose command leaves a process behind keeps its directory until that process is gone', async () => {
  const started = spawnSync(
    process.execPath,
    [
      SCRATCH,
      process.execPath,
      '-e',
      "const c = require('node:child_process').spawn('sleep', ['30'], { detached: true, stdio: 'ignore' }); c.unref(); console.log([process.env.TMPDIR, c.pid].join(' '))",
    ],
    { encoding: 'utf8' },
  );
  const [dir = '', pid = ''] = started.stdout.trim().split(' ');
  try {
    assert.equal(existsSync(dir), true, 'the process behind it uses it still');
    sweep(root());
    assert.equal(existsSync(dir), true, 'and no other run removes it');
  } finally {
    process.kill(Number(pid), 'SIGKILL');
  }
  await new Promise((resolve) => setTimeout(resolve, 200));
  sweep(root());
  assert.equal(existsSync(dir), false);
});
